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
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes } from "../src/routes/queue.js";
import { SliceDetailProjector } from "../src/domain/slices/slice-detail-projector.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { ViewProjector } from "../src/domain/view-projector.js";
import { eraseQueue, type EraseScope } from "../src/domain/queue-erasure.js";
import { RETURN_ROUTE_NOT_CARRIED_TAG } from "../src/domain/return-route.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import {
  LOCAL_CREATE_ORIGIN_DIGEST, ackStagedPulls, decidePush, getPullReceipt, holdsReceiptUnder, listStagedPulls, originUncheckedMessage, pullPayloadDigest, recordItemOrigin, resolvePulledReference, senderLocalItem, stagePull, stagedPullGroups, type StagedPullPayload,
} from "../src/domain/queue-pull.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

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

function makeSide(registry: HostRegistry, bindings: Record<string, { hostId: string; observedUrl?: string }> = {}, restored?: Database.Database): Side {
  if (restored) migrate(restored, ALL_MIGRATIONS);
  const db = restored ?? cloneAllMigrationsTestDb();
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

  it("route: a reply to a parent erased here is delivered without the link; the parent's receipt still matches a retry", async () => {
    const parent = await (await accept("dell", "qitem-parent-gone", { ...BASE, qitemId: "qitem-parent-gone" })).json() as { localQitemId: string };
    await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: parent.localQitemId, action: "delete" }] } });
    expect(laptop.repo.getById(parent.localQitemId)).toBeNull();
    expect(resolvePulledReference(laptop.db, "qitem-parent-gone", "host-sender")).toBeNull();
    expect(resolvePulledReference(laptop.db, parent.localQitemId, "host-sender")).toBeNull();
    const res = await accept("dell", "qitem-reply-gone", { ...BASE, qitemId: "qitem-reply-gone", replyTo: "qitem-parent-gone" });
    expect(res.status).toBe(200);
    const reply = await res.json() as { outcome: string; localQitemId: string };
    expect(reply.outcome).toBe("accepted");
    const row = laptop.repo.getById(reply.localQitemId)!;
    expect(row.replyTo ?? null).toBeNull();
    expect(row.tags).toContain("pull-reply-to-unresolved:qitem-parent-gone");
    const retry = await (await accept("dell", "qitem-parent-gone", { ...BASE, qitemId: "qitem-parent-gone" })).json() as { outcome: string; localQitemId: string };
    expect(retry).toMatchObject({ outcome: "already-accepted", localQitemId: parent.localQitemId });
  });
});

// #4345: a reply pulled before the item it answers is linked once that sender's receipt for the item names a local row.
describe("a pulled reply that arrived before its parent", () => {
  const UPDATE = { ...BASE, destinationSession: "human-founder@external", humanIntent: "update", summary: "Status", evidenceRef: "/proof.md" };
  const acceptAs = (senderHostId: string, remoteId: string, create: Record<string, unknown>) => {
    const payload = payloadFor(create);
    return as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: "dell", senderHostId, item: { qitemId: remoteId, digest: pullPayloadDigest(payload), payload } }),
    }, LOCAL));
  };
  const local = async (res: Response) => ((await res.json()) as { localQitemId: string }).localQitemId;

  it("is linked when the same sender's parent is accepted; the tag and the reply's notification stay as they were", async () => {
    const reply = await local(await accept("dell", "qitem-late-reply", { ...UPDATE, qitemId: "qitem-late-reply", replyTo: "qitem-late-parent" }));
    const before = laptop.repo.getById(reply)!;
    expect(before.replyTo ?? null).toBeNull();
    const transitions = laptop.repo.listTransitions(reply);
    const wakes = laptop.db.prepare("SELECT COUNT(*) c FROM queue_transition_wakes WHERE qitem_id = ?").get(reply);
    const parent = await local(await accept("dell", "qitem-late-parent", { ...BASE, qitemId: "qitem-late-parent" }));
    const after = laptop.repo.getById(reply)!;
    expect(after.replyTo).toBe(parent);
    expect(after.tags).toContain("pull-reply-to-unresolved:qitem-late-parent");
    // Only the link and what is read from it changed.
    const unlinked = (item: object) => ({ ...item, replyTo: null, replyToFallback: null, decisionRevision: null });
    expect(unlinked(after)).toEqual(unlinked(before));
    expect(laptop.repo.relatedTo(parent).map((r) => [r.item.qitemId, r.relation])).toEqual([[reply, "reply-to"]]);
    // The history gains one note, in the state the reply already had: no state change, no wake, no notification.
    const added = laptop.repo.listTransitions(reply).slice(transitions.length);
    expect(added).toHaveLength(1);
    // RECORD is the quiet level: recorded, never sent.
    expect(added[0]).toMatchObject({ state: before.state, actorSession: "daemon@system", closureReason: null, closureTarget: null,
      ownerNotificationKind: null, ownerNotificationLevel: "RECORD" });
    expect(added[0]!.transitionNote).toBe(`reply linked to its parent ${parent}, which arrived after it (the sender's qitem-late-parent); nothing was sent`);
    expect(laptop.db.prepare("SELECT COUNT(*) c FROM queue_transition_wakes WHERE qitem_id = ?").get(reply)).toEqual(wakes);
  });

  it("is linked when the same sender pushes the parent under its own id, and the pull that adopts it keeps the link", async () => {
    const reply = await local(await accept("dell", "qitem-late-reply-2", { ...UPDATE, qitemId: "qitem-late-reply-2", replyTo: "qitem-late-parent-2" }));
    const pushed = { ...BASE, qitemId: "qitem-late-parent-2", tags: ["cross-host"] };
    expect((await as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": BASE.sourceSession, "X-OpenRig-Relay": "host-sender", "X-OpenRig-Provenance": "transport:v1" },
      body: JSON.stringify(pushed),
    }))).status).toBe(201);
    // The push's origin names the same sender as the reply's receipt: the reply is linked, and its wait goes.
    expect(laptop.repo.getById(reply)!.replyTo).toBe("qitem-late-parent-2");
    expect(laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_unresolved_replies WHERE local_qitem_id = ?").get(reply)).toEqual({ c: 0 });
    expect(await (await accept("dell", "qitem-late-parent-2", pushed)).json()).toEqual({ outcome: "already-accepted", localQitemId: "qitem-late-parent-2" });
    expect(laptop.repo.getById(reply)!.replyTo).toBe("qitem-late-parent-2");
    expect(laptop.repo.listTransitions(reply).filter((t) => t.transitionNote?.startsWith("reply linked to its parent"))).toHaveLength(1);
  });

  it("the other order: a parent the same sender pushed first is the reply's link when the reply is accepted, with no wait and no note", async () => {
    const pushed = { ...BASE, qitemId: "qitem-early-parent", tags: ["cross-host"] };
    expect((await as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": BASE.sourceSession, "X-OpenRig-Relay": "host-sender", "X-OpenRig-Provenance": "transport:v1" },
      body: JSON.stringify(pushed),
    }))).status).toBe(201);
    const reply = await local(await accept("dell", "qitem-early-reply", { ...UPDATE, qitemId: "qitem-early-reply", replyTo: "qitem-early-parent" }));
    expect(laptop.repo.getById(reply)!.replyTo).toBe("qitem-early-parent");
    expect(laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_unresolved_replies WHERE local_qitem_id = ?").get(reply)).toEqual({ c: 0 });
    expect(laptop.repo.listTransitions(reply).filter((t) => t.transitionNote?.startsWith("reply linked to its parent"))).toEqual([]);
  });

  it("a push of the parent whose sender isn't proven links nothing: the reply keeps waiting", async () => {
    const reply = await local(await accept("dell", "qitem-unproven-reply", { ...UPDATE, qitemId: "qitem-unproven-reply", replyTo: "qitem-unproven-parent" }));
    expect((await as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": BASE.sourceSession },
      body: JSON.stringify({ ...BASE, qitemId: "qitem-unproven-parent", tags: ["cross-host"] }),
    }))).status).toBe(201);
    expect(laptop.repo.getById(reply)!.replyTo ?? null).toBeNull();
    expect(laptop.db.prepare("SELECT remote_parent_id FROM queue_pull_unresolved_replies WHERE local_qitem_id = ?").get(reply)).toEqual({ remote_parent_id: "qitem-unproven-parent" });
  });

  it("a push of the parent that names the sender but doesn't prove it, from a caller on this machine, links nothing even when that sender is the reply's", async () => {
    const reply = await local(await accept("dell", "qitem-named-reply", { ...UPDATE, qitemId: "qitem-named-reply", replyTo: "qitem-named-parent" }));
    // This daemon is the host the reply's receipt names, and the caller names a seat on it. Nothing relayed the create and no daemon minted it, so
    // the sender is named, not proven: only a relayed or minted sender links a waiting reply.
    const res = await as("host-sender", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": BASE.sourceSession },
      body: JSON.stringify({ ...BASE, qitemId: "qitem-named-parent" }),
    }, LOCAL));
    expect(res.status).toBe(201);
    expect(laptop.repo.getById("qitem-named-parent")).toMatchObject({ qitemId: "qitem-named-parent" });
    // The push is recorded as this machine's own create, which is what makes it a named sender: without the local caller there would be no origin at all.
    expect(laptop.db.prepare("SELECT sender_host_id, digest FROM queue_item_origins WHERE qitem_id = 'qitem-named-parent'").get())
      .toEqual({ sender_host_id: "host-sender", digest: LOCAL_CREATE_ORIGIN_DIGEST });
    expect(laptop.repo.getById(reply)!.replyTo ?? null).toBeNull();
    expect(laptop.db.prepare("SELECT remote_parent_id FROM queue_pull_unresolved_replies WHERE local_qitem_id = ?").get(reply)).toEqual({ remote_parent_id: "qitem-named-parent" });
    expect(laptop.repo.listTransitions(reply).filter((t) => t.transitionNote?.startsWith("reply linked to its parent"))).toEqual([]);
  });

  it("is linked when the parent is the same sender's push, moved to another local id here", async () => {
    const parentId = "qitem-qa-reassigned-parent";
    const replyId = "qitem-qa-reassigned-reply";
    const reply = await local(await accept("dell", replyId, { ...UPDATE, qitemId: replyId, replyTo: parentId }));
    const pushed = { ...BASE, qitemId: parentId, tags: ["cross-host"] };
    const pushAs = (relay: string) => as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": BASE.sourceSession, "X-OpenRig-Relay": relay, "X-OpenRig-Provenance": "transport:v1" },
      body: JSON.stringify(pushed),
    }));
    expect((await pushAs("host-other")).status).toBe(201);
    const reassigned = await pushAs("host-sender");
    expect(reassigned.status).toBe(201);
    const parent = (await reassigned.json() as { qitemId: string }).qitemId;
    expect(parent).not.toBe(parentId);
    // Linked as the push's receipt is written.
    expect(laptop.repo.getById(reply)?.replyTo).toBe(parent);
    const adopted = await accept("dell", parentId, pushed);
    expect(adopted.status).toBe(200);
    expect(await adopted.json()).toMatchObject({ outcome: "already-accepted", localQitemId: parent });
    expect(laptop.repo.getById(reply)?.replyTo).toBe(parent);
  });

  it("a pushed update a pull adopts is never linked from tags its sender wrote", async () => {
    // The sender's own tags name an unresolved parent; this host dropped no link for this row.
    const pushedReply = { ...UPDATE, qitemId: "qitem-late-pushed", tags: ["cross-host", "pull-reply-to-unresolved:qitem-late-parent-5"] };
    expect((await as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": BASE.sourceSession, "X-OpenRig-Relay": "host-sender", "X-OpenRig-Provenance": "transport:v1" },
      body: JSON.stringify(pushedReply),
    }))).status).toBe(201);
    expect(await (await accept("dell", "qitem-late-pushed", pushedReply)).json()).toEqual({ outcome: "already-accepted", localQitemId: "qitem-late-pushed" });
    const parent = await local(await accept("dell", "qitem-late-parent-5", { ...BASE, qitemId: "qitem-late-parent-5" }));
    expect(laptop.repo.getById("qitem-late-pushed")!.replyTo ?? null).toBeNull();
    expect(laptop.repo.relatedTo(parent)).toEqual([]);
  });

  it("a listing that names the local id a push was moved to adds no second receipt for that row", async () => {
    // Another sender holds the id, so this sender's push moves to a new local id with its receipt.
    const pushed = { ...BASE, qitemId: "qitem-moved-id", tags: ["cross-host"] };
    const pushAs = (relay: string, body: Record<string, unknown>) => as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": BASE.sourceSession, "X-OpenRig-Relay": relay, "X-OpenRig-Provenance": "transport:v1" },
      body: JSON.stringify(body),
    }));
    expect((await pushAs("host-other", pushed)).status).toBe(201);
    const moved = (await (await pushAs("host-sender", pushed)).json() as { qitemId: string }).qitemId;
    const res = await accept("dell", moved, pushed);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "already-accepted", localQitemId: moved });
    expect(laptop.db.prepare("SELECT COUNT(*) c FROM queue_pull_receipts WHERE local_qitem_id = ?").get(moved)).toEqual({ c: 1 });
  });

  it("a reply canceled before its parent arrives: the link's note stays in its history, and the state-change readers show the one cancellation", async () => {
    const reply = await local(await accept("dell", "qitem-reader-reply", { ...UPDATE, qitemId: "qitem-reader-reply", replyTo: "qitem-reader-parent" }));
    const rig = laptop.repo.getById(reply)!.sourceSession.split("@").slice(1).join("@");
    laptop.repo.update({ qitemId: reply, state: "canceled", actorSession: "closer@rig-b", transitionNote: "withdrawn" });
    const parent = await local(await accept("dell", "qitem-reader-parent", { ...BASE, qitemId: "qitem-reader-parent" }));
    expect(laptop.repo.getById(reply)).toMatchObject({ state: "canceled", replyTo: parent });
    expect(laptop.db.prepare("SELECT actor_session, state FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1").get(reply))
      .toEqual({ actor_session: "daemon@system", state: "canceled" });
    const recent = async (limit: number) => ((await (await laptop.app.request(`/api/queue/recent-transitions?rig=${encodeURIComponent(rig)}&limit=${limit}`)).json()) as
      Array<{ qitemId: string; actorSession: string; change: string }>).filter((row) => row.qitemId === reply).map((row) => [row.change, row.actorSession]);
    expect(await recent(1)).toEqual([["canceled", "closer@rig-b"]]);
    expect(await recent(20)).toEqual([["canceled", "closer@rig-b"]]);
    expect(await (await laptop.app.request(`/api/queue/${reply}`)).json()).toMatchObject({ closingTransition: { actorSession: "closer@rig-b" } });
    const slicesRoot = mkdtempSync(join(tmpdir(), "reply-link-slice-"));
    try {
      const story = new SliceDetailProjector({ db: laptop.db, indexer: new SliceIndexer({ db: laptop.db, slicesRoot, dogfoodEvidenceRoot: null }) }).project({
        name: "pull-slice", missionId: null, slicePath: slicesRoot, displayName: "Pull", railItem: null, status: "active",
        rawStatus: null, qitemIds: [reply], commitRefs: [], proofPacket: null, lastActivityAt: null, files: [], workflowSpec: null,
      }).story.events.filter((row) => row.kind === "transition.canceled").map((row) => row.actorSession);
      expect(story).toEqual(["closer@rig-b"]);
    } finally {
      rmSync(slicesRoot, { recursive: true, force: true });
    }
    const activity = () => (new ViewProjector(laptop.db, new EventBus(laptop.db)).show("activity", { limit: 50 }).rows as
      Array<{ qitem_id: string; state: string; actor_session: string }>).filter((row) => row.qitem_id === reply && row.state === "canceled").map((row) => row.actor_session);
    expect(activity()).toEqual(["closer@rig-b"]);
    // Only the daemon's own note is skipped: a seat's note that starts the same way is listed as before.
    laptop.repo.update({ qitemId: reply, actorSession: "closer@rig-b", transitionNote: "reply linked to its parent by hand" });
    expect(await recent(20)).toEqual([["canceled", "closer@rig-b"], ["canceled", "closer@rig-b"]]);
    expect(activity()).toEqual(["closer@rig-b", "closer@rig-b"]);
  });

  it.each(["live", "archived"])("a scrub keeps only the link note's fixed text, and the readers still skip it (%s history)", async (where) => {
    const reply = await local(await accept("dell", "qitem-scrub-reply", { ...UPDATE, qitemId: "qitem-scrub-reply", replyTo: "qitem-scrub-parent" }));
    const rig = laptop.repo.getById(reply)!.sourceSession.split("@").slice(1).join("@");
    laptop.repo.update({ qitemId: reply, state: "canceled", actorSession: "closer@rig-b", transitionNote: "withdrawn" });
    await local(await accept("dell", "qitem-scrub-parent", { ...BASE, qitemId: "qitem-scrub-parent" }));
    if (where === "archived") {
      laptop.db.transaction(() => {
        laptop.db.prepare(`INSERT INTO queue_transitions_archive
          (transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, identity_provenance, archived_at)
          SELECT transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target, identity_provenance, ?
          FROM queue_transitions WHERE qitem_id = ?`).run(new Date().toISOString(), reply);
        laptop.db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(reply);
      })();
    }
    await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: reply, action: "scrub" }] } });
    const table = where === "archived" ? "queue_transitions_archive" : "queue_transitions";
    expect(laptop.db.prepare(`SELECT actor_session, transition_note FROM ${table} WHERE qitem_id = ? ORDER BY transition_id`).all(reply)).toEqual(
      expect.arrayContaining([{ actor_session: "closer@rig-b", transition_note: null }, { actor_session: "daemon@system", transition_note: "reply linked to its parent" }]));
    expect(laptop.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE qitem_id = ? AND transition_note LIKE '%qitem-%'`).get(reply)).toEqual({ n: 0 });
    const recent = async (limit: number) => ((await (await laptop.app.request(`/api/queue/recent-transitions?rig=${encodeURIComponent(rig)}&limit=${limit}`)).json()) as
      Array<{ qitemId: string; actorSession: string; change: string }>).filter((row) => row.qitemId === reply).map((row) => [row.change, row.actorSession]);
    expect(await recent(1)).toEqual([["canceled", "closer@rig-b"]]);
    expect(await recent(20)).toEqual([["canceled", "closer@rig-b"]]);
    if (where === "live") {
      const activity = (new ViewProjector(laptop.db, new EventBus(laptop.db)).show("activity", { limit: 50 }).rows as
        Array<{ qitem_id: string; state: string; actor_session: string }>).filter((row) => row.qitem_id === reply && row.state === "canceled").map((row) => row.actor_session);
      expect(activity).toEqual(["closer@rig-b"]);
    }
  });

  it("a human update's wait for its parent is recorded, cleared when it is linked, and erased with the row", async () => {
    const waiting = () => laptop.db.prepare("SELECT local_qitem_id, sender_host_id, remote_parent_id FROM queue_pull_unresolved_replies ORDER BY local_qitem_id").all();
    const reply = await local(await accept("dell", "qitem-wait-1", { ...UPDATE, qitemId: "qitem-wait-1", replyTo: "qitem-wait-parent" }));
    const plain = await local(await accept("dell", "qitem-wait-plain", { ...BASE, qitemId: "qitem-wait-plain", replyTo: "qitem-wait-parent" }));
    expect(laptop.repo.getById(plain)!.tags).toContain("pull-reply-to-unresolved:qitem-wait-parent");
    expect(waiting()).toEqual([{ local_qitem_id: reply, sender_host_id: "host-sender", remote_parent_id: "qitem-wait-parent" }]);
    const parent = await local(await accept("dell", "qitem-wait-parent", { ...BASE, qitemId: "qitem-wait-parent" }));
    expect(laptop.repo.getById(reply)!.replyTo).toBe(parent);
    expect(waiting()).toEqual([]);
    // Erasure, by delete or by scrub, takes a reply's wait with it.
    const deleted = await local(await accept("dell", "qitem-wait-2", { ...UPDATE, qitemId: "qitem-wait-2", replyTo: "qitem-wait-later" }));
    const scrubbed = await local(await accept("dell", "qitem-wait-3", { ...UPDATE, qitemId: "qitem-wait-3", replyTo: "qitem-wait-later" }));
    expect(waiting()).toHaveLength(2);
    await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: deleted, action: "delete" }, { qitemId: scrubbed, action: "scrub" }] } });
    expect(waiting()).toEqual([]);
    await accept("dell", "qitem-wait-later", { ...BASE, qitemId: "qitem-wait-later" });
    expect(laptop.repo.getById(scrubbed)!.replyTo ?? null).toBeNull();
  });

  it("a reply an earlier build pulled waits after the upgrade, and is linked when its parent arrives", async () => {
    // The earlier build: no wait table. The accept still answers, tags the reply, and records no wait.
    laptop.db.exec("DROP TABLE queue_pull_unresolved_replies; DELETE FROM schema_migrations WHERE name LIKE '208_queue_pull_unresolved_replies%'");
    const reply = await local(await accept("dell", "qitem-up-reply", { ...UPDATE, qitemId: "qitem-up-reply", replyTo: "qitem-up-parent" }));
    const gone = await local(await accept("dell", "qitem-up-gone", { ...UPDATE, qitemId: "qitem-up-gone", replyTo: "qitem-up-erased" }));
    const erased = await local(await accept("dell", "qitem-up-erased", { ...BASE, qitemId: "qitem-up-erased" }));
    await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: erased, action: "delete" }] } });
    expect(laptop.repo.getById(reply)!.tags).toContain("pull-reply-to-unresolved:qitem-up-parent");
    // Tags that aren't the accept's own evidence: one added later, one in another case, and two on one row.
    const added = await local(await accept("dell", "qitem-up-added", { ...UPDATE, qitemId: "qitem-up-added" }));
    laptop.repo.addTags({ qitemId: added, tags: ["pull-reply-to-unresolved:qitem-up-parent"], actorSession: "dev@rig-b" });
    const folded = await local(await accept("dell", "qitem-up-folded", { ...UPDATE, qitemId: "qitem-up-folded" }));
    laptop.db.prepare("UPDATE queue_items SET tags = json_insert(tags, '$[#]', 'PULL-REPLY-TO-UNRESOLVED:qitem-up-parent') WHERE qitem_id = ?").run(folded);
    const twice = await local(await accept("dell", "qitem-up-twice", { ...UPDATE, qitemId: "qitem-up-twice", replyTo: "qitem-up-parent" }));
    laptop.db.prepare("UPDATE queue_items SET tags = json_insert(tags, '$[#]', 'pull-reply-to-unresolved:qitem-up-other') WHERE qitem_id = ?").run(twice);
    // A later tag for another parent says nothing about this row's own tag; a row with unreadable tags is passed over.
    const otherAdded = await local(await accept("dell", "qitem-up-other-added", { ...UPDATE, qitemId: "qitem-up-other-added", replyTo: "qitem-up-parent" }));
    laptop.repo.addTags({ qitemId: otherAdded, tags: ["note-pull-reply-to-unresolved:qitem-up-elsewhere"], actorSession: "dev@rig-b" });
    await laptop.repo.create({ qitemId: "qitem-up-bad-tags", sourceSession: "x@y", destinationSession: "dev@rig-b", body: "b", nudge: false });
    laptop.db.prepare("UPDATE queue_items SET tags = 'not json' WHERE qitem_id = 'qitem-up-bad-tags'").run();
    await laptop.repo.create({ qitemId: "qitem-up-object-tags", ...UPDATE, sourceSession: "x@y" });
    laptop.db.prepare(`UPDATE queue_items SET tags = '{"a":"pull-reply-to-unresolved:qitem-up-parent"}' WHERE qitem_id = 'qitem-up-object-tags'`).run();
    // The same shapes on pulled updates that otherwise qualify (a pull receipt, update intent, the accept's own tag): only
    // the tag shape keeps them from waiting.
    const badJson = await local(await accept("dell", "qitem-up-bad-json", { ...UPDATE, qitemId: "qitem-up-bad-json", replyTo: "qitem-up-parent" }));
    laptop.db.prepare("UPDATE queue_items SET tags = 'not json' WHERE qitem_id = ?").run(badJson);
    const objectShape = await local(await accept("dell", "qitem-up-object", { ...UPDATE, qitemId: "qitem-up-object", replyTo: "qitem-up-parent" }));
    laptop.db.prepare(`UPDATE queue_items SET tags = '{"a":"pull-reply-to-unresolved:qitem-up-parent"}' WHERE qitem_id = ?`).run(objectShape);
    // The upgrade: only the replies whose parent hasn't arrived, with the accept's one tag, wait.
    migrate(laptop.db, ALL_MIGRATIONS);
    expect(laptop.db.prepare("SELECT local_qitem_id, sender_host_id, remote_parent_id FROM queue_pull_unresolved_replies ORDER BY local_qitem_id").all())
      .toEqual([reply, otherAdded].sort().map((id) => ({ local_qitem_id: id, sender_host_id: "host-sender", remote_parent_id: "qitem-up-parent" })));
    expect(laptop.repo.getById(gone)!.replyTo ?? null).toBeNull();
    const parent = await local(await accept("dell", "qitem-up-parent", { ...BASE, qitemId: "qitem-up-parent" }));
    expect(laptop.repo.getById(reply)!.replyTo).toBe(parent);
    expect(laptop.repo.getById(otherAdded)!.replyTo).toBe(parent);
    for (const other of [added, folded, twice]) expect(laptop.repo.getById(other)!.replyTo ?? null).toBeNull();
    // Read directly: the repository can't read a row whose tags aren't JSON.
    for (const other of [badJson, objectShape]) {
      expect(laptop.db.prepare("SELECT reply_to FROM queue_items WHERE qitem_id = ?").get(other)).toEqual({ reply_to: null });
    }
  });

  it("a reply chain longer than any fixed depth still never closes into a cycle", async () => {
    // r0 waits for p. Local updates c1..c1100 reply up from r0, and the sender pushes p under its id replying to c1100:
    // linking r0 to p when a pull adopts p would close a loop 1,102 links long.
    const r0 = await local(await accept("dell", "qitem-deep-0", { ...UPDATE, qitemId: "qitem-deep-0", replyTo: "qitem-deep-p" }));
    let previous = r0;
    for (let n = 1; n <= 1_100; n += 1) {
      const id = `qitem-deep-${n}`;
      await laptop.repo.create({ qitemId: id, ...UPDATE, sourceSession: "x@y", replyTo: previous });
      previous = id;
    }
    const pushed = { ...UPDATE, qitemId: "qitem-deep-p", replyTo: previous, tags: ["cross-host"] };
    const res = await as("host-laptop", () => laptop.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": BASE.sourceSession, "X-OpenRig-Relay": "host-sender", "X-OpenRig-Provenance": "transport:v1" },
      body: JSON.stringify(pushed),
    }));
    expect(res.status).toBe(201);
    expect(laptop.repo.getById("qitem-deep-p")!.replyTo).toBe(previous);
    expect(await (await accept("dell", "qitem-deep-p", pushed)).json()).toEqual({ outcome: "already-accepted", localQitemId: "qitem-deep-p" });
    expect(laptop.repo.getById(r0)!.replyTo ?? null).toBeNull();
  }, 60_000);

  it("a reply that names its own id, delivered again, never becomes its own reply", async () => {
    const create = { ...UPDATE, qitemId: "qitem-late-self", replyTo: "qitem-late-self" };
    const reply = await local(await accept("dell", "qitem-late-self", create));
    expect(await (await accept("dell", "qitem-late-self", create)).json()).toEqual({ outcome: "already-accepted", localQitemId: reply });
    expect(laptop.repo.getById(reply)!.replyTo ?? null).toBeNull();
  });

  it("a link that would close a reply chain into a cycle is left out", async () => {
    // A is pulled first, replying to B; B, pulled later, replies to A, which is now here: linking A to B would close a loop.
    const a = await local(await accept("dell", "qitem-loop-a", { ...UPDATE, qitemId: "qitem-loop-a", replyTo: "qitem-loop-b" }));
    const b = await local(await accept("dell", "qitem-loop-b", { ...UPDATE, qitemId: "qitem-loop-b", replyTo: "qitem-loop-a" }));
    expect(laptop.repo.getById(b)!.replyTo).toBe(a);
    expect(laptop.repo.getById(a)!.replyTo ?? null).toBeNull();
  });

  it("an equal id from another sender, or a row that isn't a human update, is never linked", async () => {
    const stranger = await local(await acceptAs("host-other", "qitem-late-reply-3", { ...UPDATE, qitemId: "qitem-late-reply-3", replyTo: "qitem-late-parent-3" }));
    const plain = await local(await accept("dell", "qitem-late-plain", { ...BASE, qitemId: "qitem-late-plain", replyTo: "qitem-late-parent-3" }));
    expect(laptop.repo.getById(plain)!.tags).toContain("pull-reply-to-unresolved:qitem-late-parent-3");
    const parent = await local(await accept("dell", "qitem-late-parent-3", { ...BASE, qitemId: "qitem-late-parent-3" }));
    expect(laptop.repo.getById(stranger)!.replyTo ?? null).toBeNull();
    expect(laptop.repo.getById(plain)!.replyTo ?? null).toBeNull();
    expect(laptop.repo.relatedTo(parent)).toEqual([]);
  });
});

// #3269 (CodeRabbit 4752473407): a JSON root that isn't an object is invalid input on both pull write routes.
describe("pull routes refuse a request body that isn't a JSON object", () => {
  it.each([["null", "null"], ["a list", "[]"], ["a number", "7"]])("%s: 400 pull_body_invalid on accept and ack", async (_label, text) => {
    for (const [path, side, host] of [["/api/queue/pull/accept", "laptop", "host-laptop"], ["/api/queue/pull/v2/ack", "sender", "host-sender"]] as const) {
      const app = side === "laptop" ? laptop.app : sender.app;
      const res = await as(host, () => app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: text }, LOCAL));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "pull_body_invalid" });
    }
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

describe("a pulled create keeps the sender's fallback route, as a pushed one does", () => {
  it("with no route named, a fallback to the sender's own address gives the row that address, attributed to the entry", async () => {
    const json = await (await accept("dell", "qitem-fallback", { ...BASE, qitemId: "qitem-fallback", returnRouteFallback: "self" })).json() as { localQitemId: string };
    expect(laptop.repo.getById(json.localQitemId)).toMatchObject({ returnRoute: "orch@rig-a@dell", returnRouteBasis: "caller" });
  });

  it("a named route still wins over the fallback, and without the fallback the row has no route, as before", async () => {
    const named = await (await accept("dell", "qitem-fallback-named", { ...BASE, qitemId: "qitem-fallback-named",
      returnRoute: "lead@rig-a@host-sender", returnRouteBasis: "named", returnRouteFallback: "self" })).json() as { localQitemId: string };
    expect(laptop.repo.getById(named.localQitemId)!.returnRoute).toBe("lead@rig-a@dell");
    const none = await (await accept("dell", "qitem-no-fallback", { ...BASE, qitemId: "qitem-no-fallback" })).json() as { localQitemId: string };
    expect(laptop.repo.getById(none.localQitemId)!.returnRoute ?? null).toBeNull();
  });

  it("a sender whose origin was unknown gets no fallback: its name may be another seat's here", async () => {
    const payload: StagedPullPayload = { create: { ...BASE, sourceSession: "orch@rig-a", qitemId: "qitem-fallback-unknown", returnRouteFallback: "self" }, carriedProvenance: "origin-unknown:v1" };
    const res = await as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: "dell", senderHostId: "host-sender", item: { qitemId: "qitem-fallback-unknown", digest: pullPayloadDigest(payload), payload } }),
    }, LOCAL));
    const json = await res.json() as { localQitemId: string };
    expect(laptop.repo.getById(json.localQitemId)!.returnRoute ?? null).toBeNull();
  });
});

// The create route's fallback (`returnRouteFallback: "self"`, a front door's seat) is for a create this machine's own client
// sent. A pushed or forwarded create's bare sender would name a seat of this machine with the same name, possibly another
// team's, so it's created unrouted, as before the fallback.
describe("the create route's self fallback is only for a proven local create", () => {
  const create = (extra: Record<string, unknown>, headers: Record<string, string>, env: unknown) => as("host-laptop", () =>
    laptop.app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ sourceSession: "claude-app@team", destinationSession: "dev@rig-b", body: "Report back", nudge: false,
        returnRouteFallback: "self", ...extra }) }, env));
  const routeOf = async (res: Response) => { const json = await res.json() as { qitemId?: string; returnRoute?: string | null };
    return laptop.repo.getById(json.qitemId!)?.returnRoute ?? null; };
  it("a local client naming its seat: the fallback is its own seat", async () => {
    expect(await routeOf(await create({}, { "X-OpenRig-Session": "claude-app@team" }, LOCAL))).toBe("claude-app@team");
  });
  it("a forwarded create (the cross-host tag) with a bare sender: unrouted", async () => {
    expect(await routeOf(await create({ tags: ["cross-host"] }, { "X-OpenRig-Session": "claude-app@team" }, LOCAL))).toBeNull();
  });
  it("a pushed create from another machine with a bare sender: unrouted", async () => {
    expect(await routeOf(await create({}, { "X-OpenRig-Session": "claude-app@team" }, { incoming: { socket: { remoteAddress: "203.0.113.7" } } }))).toBeNull();
  });
  // A pushed create whose sender names its own host (another host than this one) can't name a seat here: its fallback goes back to
  // that host, as the same item's pulled copy does.
  it("a pushed create whose sender names another host keeps that host's seat as its route, as its pulled copy does", async () => {
    expect(await routeOf(await create({ sourceSession: "claude-app@team@host-sender" },
      { "X-OpenRig-Session": "claude-app@team@host-sender", "X-OpenRig-Relay": "host-sender" },
      { incoming: { socket: { remoteAddress: "203.0.113.7" } } }))).toBe("claude-app@team@host-sender");
  });
  it("a sender naming another host whose origin is unknown gets no fallback", async () => {
    expect(await routeOf(await create({ sourceSession: "claude-app@team@host-sender" },
      { "X-OpenRig-Session": "claude-app@team@host-sender", "X-OpenRig-Relay": "host-sender", "X-OpenRig-Origin-Unknown": "true" },
      { incoming: { socket: { remoteAddress: "203.0.113.7" } } }))).toBeNull();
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

  // --host resolves its token alias-first; a destination's location is a machine id instead (0.8.2), the next test, which
  // queue-network-row-address.test.ts also covers for the same collision.
  it("sender: a --host retry names its entry by exact id before another entry's hostId, as the normal resolver does", async () => {
    const registry: HostRegistry = {
      hosts: [{ id: "box", transport: "http", url: "http://box:7433", queue_delivery: "pull" }],
      pullReceivers: [{ id: "laptop", hostId: "box", queue_delivery: "pull" }],
    };
    const side = makeSide(registry);
    try {
      const send = () => as("host-sender", () => side.app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
        body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "b", hostId: "box", hostExplicit: true, qitemId: "qitem-exact" }),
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

  it("sender: a destination's location is staged for the receiver whose machine id it is; an older CLI's --host, with no flag, for the entry it names", async () => {
    const registry: HostRegistry = {
      hosts: [{ id: "box", transport: "http", url: "http://box:7433", queue_delivery: "pull" }],
      pullReceivers: [{ id: "laptop", hostId: "box", queue_delivery: "pull" }],
    };
    const side = makeSide(registry);
    try {
      const send = (qitemId: string, flag: Record<string, unknown>) => as("host-sender", () => side.app.request("/api/queue/create", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a" },
        body: JSON.stringify({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "b", hostId: "box", qitemId, ...flag }),
      }));
      // Control: this passed before the change too (a location was staged for laptop, the machine box).
      expect(await (await send("qitem-location", { hostExplicit: false })).json()).toMatchObject({ staged: true, receiver: "laptop" });
      // Red before: read as a location, the older CLI's --host box was staged for laptop.
      expect(await (await send("qitem-older", {})).json()).toMatchObject({ staged: true, receiver: "box" });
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

  // #4345 item 10: a relay that names this host's own id (host-laptop), beside a seat's proven local create here.
  describe("a relayed create under this host's own id", () => {
    type Created = { qitemId: string; body: string; senderQitemId?: string; advisories?: Array<{ code: string; message: string }> };
    const relayed = (id: string, body = "relayed work") => push(id, { body }, "host-laptop");
    const local = (id: string, body = "local work") => localCreate(id, { "X-OpenRig-Session": "orch@rig-a" }, { body });
    const codes = (out: Created) => out.advisories?.map((a) => a.code) ?? [];
    const unkindAll = (id: string) => laptop.db.prepare("UPDATE queue_pull_receipts SET create_kind = NULL WHERE remote_qitem_id = ?").run(id);

    it("the relay's own retry finds the row it pushed: no second row", async () => {
      const id = "qitem-self-relay-retry";
      expect((await relayed(id)).status).toBe(201);
      const retry = await relayed(id);
      expect(retry.status).toBe(201);
      const out = (await retry.json()) as Created;
      expect(out).toMatchObject({ qitemId: id, body: "relayed work" });
      expect(codes(out)).not.toContain("qitem_id_reassigned");
      expect(rows()).toBe(1);
    });

    it("a seat's row under the id: the relay arrives under a new id, and each side's retry finds its own row", async () => {
      const id = "qitem-self-local-then-relay";
      expect((await local(id)).status).toBe(201);
      const pushed = await relayed(id);
      expect(pushed.status).toBe(201);
      const theirs = (await pushed.json()) as Created;
      expect(theirs).toMatchObject({ body: "relayed work", senderQitemId: id });
      expect(theirs.qitemId).not.toBe(id);
      expect(((await (await relayed(id)).json()) as Created)).toMatchObject({ qitemId: theirs.qitemId, body: "relayed work" });
      expect(((await (await local(id)).json()) as Created)).toMatchObject({ qitemId: id, body: "local work" });
      expect(rows()).toBe(2);
    });

    it("a relay's row under the id: the seat's create arrives under a new id, and each side's retry finds its own row", async () => {
      const id = "qitem-self-relay-then-local";
      expect((await relayed(id)).status).toBe(201);
      const res = await local(id);
      expect(res.status).toBe(201);
      const mine = (await res.json()) as Created;
      expect(mine).toMatchObject({ body: "local work", senderQitemId: id });
      expect(mine.qitemId).not.toBe(id);
      expect(codes(mine)).toContain("qitem_id_reassigned");
      expect(((await (await local(id)).json()) as Created)).toMatchObject({ qitemId: mine.qitemId, body: "local work" });
      expect(((await (await relayed(id)).json()) as Created)).toMatchObject({ qitemId: id, body: "relayed work" });
      expect(laptop.repo.getById(id)?.body).toBe("relayed work");
      expect(rows()).toBe(2);
    });

    // The maintainer's second case: another host holds the id, so both creates move to new ids, each with its own receipt.
    it.each([["the seat's create", "local"], ["the relay", "relay"]] as const)(
      "another host holds the id: %s first, then the other; each moves to its own new id, and each retry finds its own row",
      async (_label, first) => {
        const id = `qitem-self-behind-other-${first}-first`;
        expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const send = { local: () => local(id), relay: () => relayed(id) };
        const second = first === "local" ? "relay" : "local";
        const a = (await (await send[first]()).json()) as Created;
        const b = (await (await send[second]()).json()) as Created;
        const byKind = { [first]: a, [second]: b } as Record<"local" | "relay", Created>;
        expect(byKind.local).toMatchObject({ body: "local work", senderQitemId: id });
        expect(byKind.relay).toMatchObject({ body: "relayed work", senderQitemId: id });
        expect(new Set([id, a.qitemId, b.qitemId]).size).toBe(3);
        expect(((await (await local(id)).json()) as Created)).toMatchObject({ qitemId: byKind.local.qitemId, body: "local work" });
        expect(((await (await relayed(id)).json()) as Created)).toMatchObject({ qitemId: byKind.relay.qitemId, body: "relayed work" });
        expect(laptop.repo.getById(id)?.body).toBe("other host's work");
        expect(rows()).toBe(3);
        expect((laptop.db.prepare("SELECT create_kind AS kind FROM queue_pull_receipts WHERE remote_qitem_id = ? ORDER BY kind").all(id) as Array<{ kind: string }>)
          .map((r) => r.kind)).toEqual(["relay", "seat"]);
        // A reply from each side to the id maps to that side's own item.
        const reply = { destinationSession: "human-founder@external", humanIntent: "update", summary: "Status", evidenceRef: "/proof.md", replyTo: id };
        const relayReply = (await (await push(`${id}-relay-reply`, { ...reply, body: "relay's reply" }, "host-laptop")).json()) as Created & { replyTo: string | null };
        const seatReply = (await (await localCreate(`${id}-seat-reply`, { "X-OpenRig-Session": "orch@rig-a" }, { ...reply, body: "seat's reply" })).json()) as Created & { replyTo: string | null };
        expect(relayReply.replyTo).toBe(byKind.relay.qitemId);
        expect(seatReply.replyTo).toBe(byKind.local.qitemId);
      },
    );

    // #4658 round 3 review (CodeRabbit): a seat's item moved to a new local id is neither side's under that id. A seat's create
    // sent under it is other work, and a lost create's read-back of that id doesn't confirm from the moved item. Before, the
    // same seat's create got the moved item back (its text not saved) and another seat's was refused as a reused id.
    it.each([
      ["the same seat", "orch@rig-a", "same"],
      ["another seat", "ops@rig-a", "other"],
    ])("a create from %s sent under the new id of a seat's moved item arrives under its own new id; the moved item answers only its own id", async (_label, seat, key) => {
      const id = `qitem-self-moved-seat-new-id-${key}`;
      const create = (rid: string, body: string) => localCreate(rid, { "X-OpenRig-Session": seat }, { sourceSession: seat, body });
      expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const moved = (await (await local(id)).json()) as Created;
      expect(moved).toMatchObject({ body: "local work", senderQitemId: id });
      const B = moved.qitemId;
      expect(B).not.toBe(id);
      const readBack = (rid: string, side = "seat") => as("host-laptop", () => laptop.app.request(`/api/queue/by-sender/${rid}?sender=host-laptop&side=${side}`, {}, LOCAL));
      // Before any create under B: the moved item doesn't confirm a create of B from either side, and says what it is.
      for (const side of ["seat", "relay"]) {
        const before = await readBack(B, side);
        expect(before.status).toBe(404);
        expect(await before.json()).toMatchObject({ error: "qitem_not_found", rowUnderId: "moved-item", sideApplied: side });
      }
      const count = rows();
      const res = await create(B, "new work under B");
      expect(res.status).toBe(201);
      const mine = (await res.json()) as Created & { createWarning?: unknown };
      expect(mine).toMatchObject({ body: "new work under B", senderQitemId: B, sourceSession: seat });
      expect(new Set([id, B, mine.qitemId]).size).toBe(3);
      expect(codes(mine)).toContain("qitem_id_reassigned");
      expect(mine.createWarning).toBeUndefined();
      expect(rows()).toBe(count + 1);
      expect(laptop.repo.getById(B)?.body).toBe("local work");
      // Each create's retry finds its own row, and the read-back of A still confirms the moved item.
      expect(((await (await create(B, "new work under B")).json()) as Created)).toMatchObject({ qitemId: mine.qitemId, body: "new work under B" });
      expect(((await (await local(id)).json()) as Created)).toMatchObject({ qitemId: B, body: "local work" });
      expect(rows()).toBe(count + 1);
      const ofA = await readBack(id);
      expect(ofA.status).toBe(200);
      expect(await ofA.json()).toMatchObject({ qitemId: B, senderQitemId: id, sideApplied: "seat" });
      // Once the create under B has arrived, a reference qualified by the sender finds what its retry finds: the seat
      // side's read-back of B confirms the new item, and a seat's reply and lineage naming B link to it. The relay side
      // still meets the moved item, a reference to A still reaches B, and a read or a write by the local id B still
      // means B.
      const ofB = await readBack(B);
      expect(ofB.status).toBe(200);
      expect(await ofB.json()).toMatchObject({ qitemId: mine.qitemId, senderQitemId: B, body: "new work under B", sideApplied: "seat" });
      const ofBRelay = await readBack(B, "relay");
      expect(ofBRelay.status).toBe(404);
      expect(await ofBRelay.json()).toMatchObject({ error: "qitem_not_found", rowUnderId: "moved-item", sideApplied: "relay" });
      const reply = { destinationSession: "human-founder@external", humanIntent: "update", summary: "Status", evidenceRef: "/proof.md" };
      const replyTo = async (rid: string, parent: string) => (await (await localCreate(rid, { "X-OpenRig-Session": seat },
        { ...reply, sourceSession: seat, body: `a reply to ${parent}`, replyTo: parent, chainOfRecord: [parent] })).json()) as Created & { replyTo: string | null; chainOfRecord: string[] };
      expect(await replyTo(`${id}-to-b`, B)).toMatchObject({ replyTo: mine.qitemId, chainOfRecord: [mine.qitemId] });
      expect(await replyTo(`${id}-to-a`, id)).toMatchObject({ replyTo: B, chainOfRecord: [B] });
      const read = await as("host-laptop", () => laptop.app.request(`/api/queue/${B}`, {}, LOCAL));
      expect(await read.json()).toMatchObject({ qitemId: B, body: "local work" });
      const write = await as("host-laptop", () => laptop.app.request(`/api/queue/${B}/update`, { method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": seat }, body: JSON.stringify({ transitionNote: "a note on B" }) }, LOCAL));
      expect(write.status).toBe(200);
      expect(await write.json()).toMatchObject({ qitemId: B });
      // With the new item gone, the read-back of B names it, so the create isn't sent again.
      laptop.db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(mine.qitemId);
      const gone = await readBack(B);
      expect(gone.status).toBe(404);
      expect(await gone.json()).toMatchObject({ error: "qitem_not_found", localQitemId: mine.qitemId, sideApplied: "seat" });
    });

    // A create that must keep its id (a late answer, found by it) can't move to a new one: under a seat's moved item's id
    // it gets the existing qitem_id_held answer, not the moved item, and nothing is written. Which seats sent it doesn't
    // enter this decision, so one case covers the same seats and other seats. (Main gave the moved item back for the same
    // seats, without saving the text, and refused other seats with qitem_id_reuse.)
    it("a create that keeps its id, sent under a seat's moved item's id, is refused as held; the moved item is unchanged", async () => {
      const id = "qitem-self-moved-seat-keeps-id";
      expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const B = ((await (await local(id)).json()) as Created).qitemId;
      expect(B).not.toBe(id);
      const count = rows();
      const seat = { hostId: "host-laptop", provenLocal: true, localCaller: true, selfHostId: "host-laptop", digest: LOCAL_CREATE_ORIGIN_DIGEST };
      expect(await as("host-laptop", () => decidePush(laptop.db, B, { ...seat, keepsId: true })))
        .toMatchObject({ kind: "refuse", code: "qitem_id_held", message: expect.stringContaining("this create keeps its id") });
      // The same create that may move gets its own item, as above.
      expect(await as("host-laptop", () => decidePush(laptop.db, B, { ...seat, keepsId: false }))).toMatchObject({ kind: "reassign" });
      expect(rows()).toBe(count);
      expect(laptop.repo.getById(B)?.body).toBe("local work");
    });

    // The seat side takes a seat receipt only under a known moved item's id. An item moved by a receipt from before this
    // host told the two creates apart keeps its earlier answers, even with a seat receipt for its id beside it (a state
    // this host doesn't write; made here directly).
    it("a seat receipt beside an older unclassified moved item doesn't take the seat side: its read-back and a seat's reply answer as before", async () => {
      const id = "qitem-self-moved-unkinded-seat-receipt";
      expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const B = ((await (await local(id)).json()) as Created).qitemId;
      unkindAll(id);
      const C = "qitem-self-moved-unkinded-other";
      await laptop.repo.create({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "other work", nudge: false, qitemId: C } as never);
      laptop.db.prepare("INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at, create_kind) VALUES (?, '', ?, ?, 'host-laptop', '2026-12-11T00:00:00.000Z', 'seat')")
        .run(C, B, LOCAL_CREATE_ORIGIN_DIGEST);
      const res = await as("host-laptop", () => laptop.app.request(`/api/queue/by-sender/${B}?sender=host-laptop&side=seat`, {}, LOCAL));
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: "qitem_not_found", rowUnderId: "unchecked", sideApplied: "seat" });
      const reply = await localCreate(`${id}-r`, { "X-OpenRig-Session": "orch@rig-a" }, { destinationSession: "human-founder@external", humanIntent: "update",
        summary: "Status", evidenceRef: "/proof.md", body: "a reply", replyTo: B, chainOfRecord: [B] });
      expect(reply.status).toBe(201);
      expect(await reply.json()).toMatchObject({ replyTo: B, chainOfRecord: [B] });
    });

    // A pull from an entry that reports this host's own id, under a seat's moved item's id, records a receipt with no kind:
    // it may be the seat's create. A seat's create under that id keeps the earlier answer there, the row under the id,
    // and says the match couldn't be checked; nothing new is refused, and the pull's item is unchanged.
    it("a seat's create under a seat's moved item's id, beside a pull receipt from this host's own id for it, keeps the earlier answer", async () => {
      const id = "qitem-self-moved-seat-pull-receipt";
      expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const B = ((await (await local(id)).json()) as Created).qitemId;
      const pulled = await outcome(await acceptFrom("dell", B, { ...BASE, body: "pulled work" }, "host-laptop"));
      expect(pulled.outcome).toBe("accepted");
      expect(pulled.localQitemId).not.toBe(B);
      const count = rows();
      const res = await local(B, "new work under B");
      expect(res.status).toBe(201);
      const out = (await res.json()) as Created;
      expect(out).toMatchObject({ qitemId: B, body: "local work" });
      expect(codes(out)).toContain("push_origin_unchecked");
      expect(rows()).toBe(count);
      expect(laptop.repo.getById(pulled.localQitemId!)?.body).toBe("pulled work");
      // Beside a relay's moved item the pull's receipt still answers the seat's create, as on main: only a seat's own moved
      // item, which main answered with the row under its id, keeps that answer.
      const other = "qitem-self-moved-relay-pull-receipt";
      expect((await push(other, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const R = ((await (await relayed(other)).json()) as Created).qitemId;
      expect((await outcome(await acceptFrom("dell", R, { ...BASE, body: "pulled work" }, "host-laptop"))).outcome).toBe("accepted");
      const asOnMain = await local(R, "new work under R");
      expect(asOnMain.status).toBe(409);
      expect(await asOnMain.json()).toMatchObject({ error: "pull_receipt_conflict" });
    });

    // A relay's receipt for the id has a kind, so it is never the seat's create: beside a seat's moved item it leaves the
    // seat's create to arrive as its own item, with no unchecked advisory.
    it("a seat's create under a seat's moved item's id, beside a relay's receipt for it, arrives as its own item", async () => {
      const id = "qitem-self-moved-seat-relay-receipt";
      expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const B = ((await (await local(id)).json()) as Created).qitemId;
      expect(B).not.toBe(id);
      const D = ((await (await relayed(B)).json()) as Created).qitemId;
      expect(D).not.toBe(B);
      const res = await local(B, "new work under B");
      expect(res.status).toBe(201);
      const out = (await res.json()) as Created;
      expect(out.qitemId).not.toBe(B);
      expect(out.qitemId).not.toBe(D);
      expect(codes(out)).toContain("qitem_id_reassigned");
      expect(codes(out)).not.toContain("push_origin_unchecked");
    });

    it("a relay's moved item answers a read-back of its new id from either side as a moved item, not as the other side's or an older record", async () => {
      const id = "qitem-self-moved-relay-new-id";
      expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const moved = (await (await relayed(id)).json()) as Created;
      expect(moved).toMatchObject({ body: "relayed work", senderQitemId: id });
      expect(moved.qitemId).not.toBe(id);
      for (const side of ["seat", "relay"]) {
        const res = await as("host-laptop", () => laptop.app.request(`/api/queue/by-sender/${moved.qitemId}?sender=host-laptop&side=${side}`, {}, LOCAL));
        expect(res.status).toBe(404);
        expect(await res.json()).toMatchObject({ error: "qitem_not_found", rowUnderId: "moved-item", sideApplied: side });
      }
      const ofA = await as("host-laptop", () => laptop.app.request(`/api/queue/by-sender/${id}?sender=host-laptop&side=relay`, {}, LOCAL));
      expect(await ofA.json()).toMatchObject({ qitemId: moved.qitemId, senderQitemId: id, sideApplied: "relay" });
    });

    // A pull entry that reports this host's own id (pointed back at this host): its earlier reply waits for the relay's item
    // under the id, never for a seat's create here.
    it("a reply pulled from this host's own id waits for the relay's moved item, not the seat's", async () => {
      const id = "qitem-self-pulled-reply";
      expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const pulled = await outcome(await acceptFrom("dell", "qitem-self-pulled-reply-r", { ...BASE, destinationSession: "human-founder@external",
        humanIntent: "update", summary: "Status", evidenceRef: "/proof.md", body: "pulled reply", replyTo: id }, "host-laptop"));
      expect(pulled.outcome).toBe("accepted");
      const replyTo = () => laptop.repo.getById(pulled.localQitemId!)?.replyTo ?? null;
      expect(replyTo()).toBeNull();
      const mine = (await (await local(id)).json()) as Created;
      expect(mine.qitemId).not.toBe(id);
      expect(replyTo()).toBeNull();
      const theirs = (await (await relayed(id)).json()) as Created;
      expect(theirs.qitemId).not.toBe(mine.qitemId);
      expect(replyTo()).toBe(theirs.qitemId);
    });

    // Review of 9ec2b2a7: a retry, a reply and a pull each reach the same side's item.
    describe("each lookup reaches the same side's item", () => {
      const reply = { destinationSession: "human-founder@external", humanIntent: "update", summary: "Status", evidenceRef: "/proof.md" };
      const pulledReply = async (remoteId: string, replyTo: string) => outcome(await acceptFrom("dell", remoteId,
        { ...BASE, ...reply, body: "pulled reply", replyTo }, "host-laptop"));

      it("a relay whose retry goes to its receipt: its reply goes there too, not to its earlier row", async () => {
        const id = "qitem-self-relay-receipt-reply";
        expect((await relayed(id)).status).toBe(201);
        const digest = (laptop.db.prepare("SELECT digest FROM queue_item_origins WHERE qitem_id = ?").get(id) as { digest: string }).digest;
        laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
        const moved = (await (await relayed(id)).json()) as Created;
        laptop.db.prepare("UPDATE queue_item_origins SET digest = ? WHERE qitem_id = ?").run(digest, id);
        expect(((await (await relayed(id)).json()) as Created).qitemId).toBe(moved.qitemId);
        const answer = (await (await push(`${id}-r`, { ...reply, body: "relay's reply", replyTo: id }, "host-laptop")).json()) as Created & { replyTo: string | null };
        expect(answer.replyTo).toBe(moved.qitemId);
      });

      it("a seat's create under the local id of a relay's moved item doesn't take that item", async () => {
        const id = "qitem-self-moved-relay-id";
        expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const theirs = (await (await relayed(id)).json()) as Created;
        const res = await local(theirs.qitemId);
        expect(res.status).toBe(201);
        const mine = (await res.json()) as Created;
        expect(mine).toMatchObject({ body: "local work" });
        expect(mine.qitemId).not.toBe(theirs.qitemId);
        expect(laptop.repo.getById(theirs.qitemId)?.body).toBe("relayed work");
      });

      it("a reply pulled from this host's own id never names a seat's row or a seat's moved item", async () => {
        const own = "qitem-self-seat-own-row";
        expect((await local(own)).status).toBe(201);
        const id = "qitem-self-seat-moved-row";
        expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const moved = (await (await local(id)).json()) as Created;
        for (const [remote, parent] of [["qitem-self-pull-r1", own], ["qitem-self-pull-r2", moved.qitemId]] as const) {
          const out = await pulledReply(remote, parent);
          expect(out.outcome).toBe("accepted");
          expect(laptop.repo.getById(out.localQitemId!)?.replyTo ?? null).toBeNull();
        }
        expect(await as("host-laptop", () => resolvePulledReference(laptop.db, own, "host-laptop"))).toBeNull();
        expect(await as("host-laptop", () => resolvePulledReference(laptop.db, moved.qitemId, "host-laptop"))).toBeNull();
      });

      it("a pull from this host's own id under a seat's row id arrives as its own row, not a conflict", async () => {
        const id = "qitem-self-pull-beside-seat";
        expect((await local(id)).status).toBe(201);
        const out = await outcome(await acceptFrom("dell", id, { ...BASE, body: "pulled work" }, "host-laptop"));
        expect(out.outcome).toBe("accepted");
        expect(out.localQitemId).not.toBe(id);
        expect(laptop.repo.getById(id)?.body).toBe("local work");
      });

      it("a pulled item under this host's own id is the relay side's, never the seat's", async () => {
        const id = "qitem-self-pull-only";
        const out = await outcome(await acceptFrom("dell", id, { ...BASE, body: "pulled work" }, "host-laptop"));
        expect(out.outcome).toBe("accepted");
        expect(await as("host-laptop", () => senderLocalItem(laptop.db, id, "host-laptop", true))).toBeNull();
        expect(await as("host-laptop", () => senderLocalItem(laptop.db, id, "host-laptop", false))).toMatchObject({ localQitemId: out.localQitemId });
      });
    });

    // Review of 10364910: a pushed reply or lineage that names only the other create's row here maps to nothing, in
    // either direction; a relay's reference goes only where the relay's create would.
    it.each([["a relay's reply, beside a seat's row", "seat"], ["a seat's reply, beside a relay's row", "relay"]] as const)(
      "%s: the reply stays unresolved and its lineage is qualified, not the other side's row", async (_label, held) => {
        const id = `qitem-self-other-parent-${held}`;
        expect((await (held === "seat" ? local(id) : relayed(id))).status).toBe(201);
        const fields = { destinationSession: "human-founder@external", humanIntent: "update", summary: "Status", evidenceRef: "/proof.md",
          body: "a reply", replyTo: id, chainOfRecord: [id] };
        const res = held === "seat"
          ? await push(`${id}-r`, fields, "host-laptop")
          : await localCreate(`${id}-r`, { "X-OpenRig-Session": "orch@rig-a" }, fields);
        expect(res.status).toBe(201);
        const out = (await res.json()) as Created & { replyTo: string | null; tags: string[]; chainOfRecord: string[] };
        expect(out.replyTo ?? null).toBeNull();
        expect(out.tags).toContain(`reply-to-unresolved:${id}`);
        expect(out.chainOfRecord).toEqual([`pushed:host-laptop:${id}`]);
      },
    );

    it("a relay's reference to an unclassified row or to its own moved item goes where its create would: nowhere yet", async () => {
      const id = "qitem-self-relay-ref-unknown";
      expect((await relayed(id)).status).toBe(201);
      laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
      expect(await as("host-laptop", () => senderLocalItem(laptop.db, id, "host-laptop", false))).toBeNull();
      const other = "qitem-self-relay-ref-moved";
      expect((await push(other, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const moved = (await (await relayed(other)).json()) as Created;
      expect(await as("host-laptop", () => senderLocalItem(laptop.db, moved.qitemId, "host-laptop", false))).toBeNull();
      const created = (await (await relayed(moved.qitemId)).json()) as Created;
      expect(created.qitemId).not.toBe(moved.qitemId);
    });

    it("a relay using the local id of a moved push from before receipts had a kind is told the match couldn't be checked", async () => {
      const id = "qitem-self-legacy-moved";
      expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const moved = (await (await relayed(id)).json()) as Created;
      unkindAll(id);
      const res = await relayed(moved.qitemId);
      expect(res.status).toBe(201);
      const out = (await res.json()) as Created;
      expect(out.qitemId).not.toBe(moved.qitemId);
      expect(codes(out)).toContain("push_origin_unchecked");
    });

    // Review of 7bc537e4 (attempt 4): another host holds the id and only the other side's receipt is here; an early
    // reference from this side names nothing yet, in either direction.
    it.each([["a relay's reply, while only the seat's receipt is here", "local"], ["a seat's reply, while only the relay's receipt is here", "relay"]] as const)(
      "%s: unresolved, with qualified lineage, not the other host's row", async (_label, first) => {
        const id = `qitem-self-early-ref-${first}`;
        expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const moved = (await (await (first === "local" ? local(id) : relayed(id))).json()) as Created;
        expect(moved.qitemId).not.toBe(id);
        const fields = { destinationSession: "human-founder@external", humanIntent: "update", summary: "Status", evidenceRef: "/proof.md",
          body: "an early reply", replyTo: id, chainOfRecord: [id] };
        const res = first === "local"
          ? await push(`${id}-r`, fields, "host-laptop")
          : await localCreate(`${id}-r`, { "X-OpenRig-Session": "orch@rig-a" }, fields);
        expect(res.status).toBe(201);
        const out = (await res.json()) as Created & { replyTo: string | null; tags: string[]; chainOfRecord: string[] };
        expect(out.replyTo ?? null).toBeNull();
        expect(out.tags).toContain(`reply-to-unresolved:${id}`);
        expect(out.chainOfRecord).toEqual([`pushed:host-laptop:${id}`]);
      },
    );

    it("on a database from before migration 214, a moved push row is unclassified: the seat side takes it, the relay side doesn't", async () => {
      const db = new Database(":memory:");
      migrate(db, ALL_MIGRATIONS.filter((m) => m.name !== "214_queue_pull_receipt_kind.sql"));
      const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
      const moved = (await repo.create({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "moved work", nudge: false } as never)).qitemId;
      db.prepare("INSERT INTO queue_item_origins (qitem_id, sender_host_id, digest, recorded_at) VALUES (?, 'host-laptop', 'sha256:payload', '2026-12-07T00:00:00.000Z')").run(moved);
      db.prepare("INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at) VALUES (?, '', 'qitem-original', 'sha256:payload', 'host-laptop', '2026-12-07T00:00:00.000Z')").run(moved);
      expect(await as("host-laptop", () => senderLocalItem(db, moved, "host-laptop", true))).toMatchObject({ localQitemId: moved });
      expect(await as("host-laptop", () => senderLocalItem(db, moved, "host-laptop", false))).toBeNull();
      db.close();
    });

    // Review of 6ab7223c (attempt 5).
    it("a reply pulled from this host's own id never names an unclassified row (no digest): unresolved, lineage qualified", async () => {
      const id = "qitem-self-pull-unknown-parent";
      expect((await local(id)).status).toBe(201);
      laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
      const out = await outcome(await acceptFrom("dell", `${id}-r`, { ...BASE, destinationSession: "human-founder@external", humanIntent: "update",
        summary: "Status", evidenceRef: "/proof.md", body: "pulled reply", replyTo: id, chainOfRecord: [id] }, "host-laptop"));
      expect(out.outcome).toBe("accepted");
      const reply = laptop.repo.getById(out.localQitemId!)!;
      expect(reply.replyTo ?? null).toBeNull();
      expect(reply.chainOfRecord).toEqual([`pulled:dell:${id}`]);
    });

    it("a seat's reply to a row with no recorded sender goes where its create goes, even beside a relay's receipt", async () => {
      const id = "qitem-self-unrecorded-row";
      await laptop.repo.create({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "local work", nudge: false, qitemId: id } as never);
      const theirs = (await (await relayed(id)).json()) as Created;
      expect(theirs.qitemId).not.toBe(id);
      expect(((await (await local(id)).json()) as Created).qitemId).toBe(id);
      const res = await localCreate(`${id}-r`, { "X-OpenRig-Session": "orch@rig-a" }, { destinationSession: "human-founder@external", humanIntent: "update",
        summary: "Status", evidenceRef: "/proof.md", body: "a reply", replyTo: id });
      expect(res.status).toBe(201);
      expect(((await res.json()) as { replyTo: string | null }).replyTo).toBe(id);
    });

    it("a database without the receipt table holds no receipt (the route's other-side check)", () => {
      const db = new Database(":memory:");
      migrate(db, ALL_MIGRATIONS.filter((m) => Number(m.name.slice(0, 3)) < 205));
      expect(holdsReceiptUnder(db, "host-laptop", "qitem-x")).toBe(false);
      db.close();
    });

    // Review of 0af6355b (attempt 6): an unknown kind may be the seat's, so the relay side's references to anything an
    // unclassified record names stay unresolved, and a pull's neighbour that isn't a relay's own row is no conflict.
    describe("what an unclassified record names, on the relay side", () => {
      const reply = { destinationSession: "human-founder@external", humanIntent: "update", summary: "Status", evidenceRef: "/proof.md" };
      // A seat's create moved behind another host's row, its receipt written before receipts had a kind.
      const legacySeatMove = async (id: string) => {
        expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const moved = (await (await local(id)).json()) as Created;
        expect(moved.qitemId).not.toBe(id);
        unkindAll(id);
        return moved.qitemId;
      };

      it("a reply pulled from this host's own id names neither the original id nor the local id of a legacy moved receipt", async () => {
        const id = "qitem-self-legacy-seat-pulled";
        const moved = await legacySeatMove(id);
        for (const [remote, parent] of [[`${id}-r1`, id], [`${id}-r2`, moved]] as const) {
          const out = await outcome(await acceptFrom("dell", remote, { ...BASE, ...reply, body: "pulled reply", replyTo: parent, chainOfRecord: [parent] }, "host-laptop"));
          expect(out.outcome).toBe("accepted");
          const row = laptop.repo.getById(out.localQitemId!)!;
          expect(row.replyTo ?? null).toBeNull();
          expect(row.chainOfRecord).toEqual([`pulled:dell:${parent}`]);
        }
        // The seat's create retry under the original id still reaches its item, saying the match couldn't be checked.
        const retry = (await (await local(id)).json()) as Created;
        expect(retry.qitemId).toBe(moved);
        expect(codes(retry)).toContain("push_origin_unchecked");
      });

      it("a relay's reply to the original id of a legacy moved receipt stays unresolved, with qualified lineage", async () => {
        const id = "qitem-self-legacy-seat-relay-ref";
        await legacySeatMove(id);
        const res = await push(`${id}-r`, { ...reply, body: "relay's reply", replyTo: id, chainOfRecord: [id] }, "host-laptop");
        expect(res.status).toBe(201);
        const out = (await res.json()) as Created & { replyTo: string | null; tags: string[]; chainOfRecord: string[] };
        expect(out.replyTo ?? null).toBeNull();
        expect(out.tags).toContain(`reply-to-unresolved:${id}`);
        expect(out.chainOfRecord).toEqual([`pushed:host-laptop:${id}`]);
      });

      // #4658 follow-up (maintainer 7597739853): the relay's receipt says the moved item is the relay's, so both replies
      // link to it, whatever the row beside it is.
      it("a relay's receipt for the id beside an unclassified row under it: a pulled and a relay's reply both link to the relay's moved item", async () => {
        const id = "qitem-self-receipt-beside-unknown";
        expect((await relayed(id)).status).toBe(201);
        laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
        const moved = (await (await relayed(id)).json()) as Created;
        expect(moved.qitemId).not.toBe(id);
        const pulled = await outcome(await acceptFrom("dell", `${id}-r1`, { ...BASE, ...reply, body: "pulled reply", replyTo: id }, "host-laptop"));
        expect(pulled.outcome).toBe("accepted");
        expect(laptop.repo.getById(pulled.localQitemId!)?.replyTo).toBe(moved.qitemId);
        const res = await push(`${id}-r2`, { ...reply, body: "relay's reply", replyTo: id }, "host-laptop");
        expect(res.status).toBe(201);
        expect(((await res.json()) as { replyTo: string | null }).replyTo).toBe(moved.qitemId);
      });

      it("a reply pulled from this host's own id naming a relay's moved local id stays unresolved", async () => {
        const id = "qitem-self-relay-moved-pulled-ref";
        expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const moved = (await (await relayed(id)).json()) as Created;
        expect(moved.qitemId).not.toBe(id);
        const out = await outcome(await acceptFrom("dell", `${id}-r`, { ...BASE, ...reply, body: "pulled reply", replyTo: moved.qitemId }, "host-laptop"));
        expect(out.outcome).toBe("accepted");
        expect(laptop.repo.getById(out.localQitemId!)?.replyTo ?? null).toBeNull();
      });

      it("a pull from this host's own id with other content under a relay's moved local id arrives as its own row, not a conflict", async () => {
        const base = "qitem-self-pull-beside-moved";
        expect((await push(base, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const id = ((await (await relayed(base)).json()) as Created).qitemId;
        const before = laptop.repo.getById(id)!.body;
        const out = await outcome(await acceptFrom("dell", id, { ...BASE, body: "pulled work" }, "host-laptop"));
        expect(out.outcome).toBe("accepted");
        expect(out.localQitemId).not.toBe(id);
        expect(laptop.repo.getById(out.localQitemId!)?.body).toBe("pulled work");
        expect(laptop.repo.getById(id)?.body).toBe(before);
      });

      it("a pull from this host's own id with other content under an unclassified row (no digest) keeps the earlier rule: a conflict, nothing stored", async () => {
        const id = "qitem-self-pull-beside-unknown";
        expect((await local(id)).status).toBe(201);
        laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
        const before = laptop.repo.getById(id)!.body;
        const count = rows();
        const out = await outcome(await acceptFrom("dell", id, { ...BASE, body: "pulled work" }, "host-laptop"));
        expect(out.outcome).toBe("conflict");
        expect(out.localQitemId).toBe(id);
        expect(rows()).toBe(count);
        expect(laptop.repo.getById(id)?.body).toBe(before);
      });

      it("a pull from this host's own id with the same content as an unclassified relay row (no digest) keeps the earlier rule: a conflict, nothing stored", async () => {
        const id = "qitem-self-pull-same-unknown";
        const create = { body: "relayed work", sourceSession: "orch@rig-a" };
        expect((await push(id, create, "host-laptop")).status).toBe(201);
        laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
        const count = rows();
        const out = await outcome(await acceptFrom("dell", id, { ...PUSHED, ...create, qitemId: id }, "host-laptop"));
        expect(out.outcome).toBe("conflict");
        expect(out.localQitemId).toBe(id);
        expect(rows()).toBe(count);
        expect(receipts()).toBe(0);
      });

      it("a seat's create with other text, after a pull adopted the relay's row under this host's own id: answered by that row with the advisory, not refused", async () => {
        const id = "qitem-self-adopted-then-seat";
        // The relay's create has the same source and destination as the seat's later one, so only the text differs.
        const relayedCreate = { body: "relayed work", sourceSession: "orch@rig-a" };
        expect((await push(id, relayedCreate, "host-laptop")).status).toBe(201);
        const adopted = await acceptFrom("dell", id, { ...PUSHED, ...relayedCreate, qitemId: id }, "host-laptop");
        // The entry declares another host, so the adoption also reports that finding; the receipt X->X is what matters.
        expect(await outcome(adopted)).toMatchObject({ outcome: "already-accepted", localQitemId: id });
        expect(laptop.db.prepare("SELECT local_qitem_id, remote_qitem_id FROM queue_pull_receipts").all()).toEqual([{ local_qitem_id: id, remote_qitem_id: id }]);
        const count = rows();
        const res = await local(id, "the seat's other text");
        expect(res.status).toBe(201);
        const out = (await res.json()) as Created;
        expect(out.qitemId).toBe(id);
        expect(codes(out)).toContain("push_origin_unchecked");
        expect(rows()).toBe(count);
        expect(laptop.repo.getById(id)?.body).toBe("relayed work");
      });

      it("a seat's create beside a pull receipt under its id that names another row still compares the pull's payload: refused, not answered by the row under the id", async () => {
        const id = "qitem-self-pull-receipt-elsewhere";
        const relayedCreate = { body: "relayed work", sourceSession: "orch@rig-a" };
        expect((await push(id, relayedCreate, "host-laptop")).status).toBe(201);
        // Another row, and a pull receipt (no kind) for this id that names it: older-build data, seeded directly.
        expect((await local("qitem-self-pull-receipt-target", "pulled work")).status).toBe(201);
        laptop.db.prepare(`INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at) VALUES (?, ?, ?, ?, ?, ?)`)
          .run("qitem-self-pull-receipt-target", "dell", id, "sha256:other", "host-laptop", new Date().toISOString());
        const count = rows();
        const res = await local(id, "the seat's other text");
        expect(res.status).toBe(409);
        const refused = (await res.json()) as { error?: string; message?: string };
        expect(refused.error).toBe("pull_receipt_conflict");
        // The refusal names the row the pull receipt points to, not the row under the id.
        expect(refused.message).toContain("qitem-self-pull-receipt-target");
        expect(rows()).toBe(count);
        expect(laptop.repo.getById(id)?.body).toBe("relayed work");
      });

      it("a relay's older row under this host's own id (no digest), scrubbed here: a pull of its staged copy is a conflict, and the erased body isn't stored again", async () => {
        const id = "qitem-self-unclassified-scrubbed";
        const secret = "erased relay work";
        expect((await relayed(id, secret)).status).toBe(201);
        laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
        expect(receipts()).toBe(0);
        await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: id, action: "scrub" }] } });
        expect(laptop.repo.getById(id)?.body).toBe("");
        const count = rows();
        const res = await acceptFrom("dell", id, { ...PUSHED, sourceSession: "orch@rig-a@host-sender", body: secret }, "host-laptop");
        expect(res.status).toBe(409);
        expect((await outcome(res)).outcome).toBe("conflict");
        expect(rows()).toBe(count);
        expect(laptop.db.prepare("SELECT 1 FROM queue_items WHERE body = ?").get(secret)).toBeUndefined();
      });

      it("without the receipt and origin tables, a seat's update keeps its parent, its own row or another host's (the route)", async () => {
        const parent = "qitem-old-fixture-parent";
        expect((await local(parent)).status).toBe(201);
        // A parent that came from another host: the seat's create wouldn't take it, so the route asks for receipts.
        const pushed = "qitem-old-fixture-pushed";
        expect((await push(pushed, { body: "other host's work" }, "host-sender")).status).toBe(201);
        // An older fixture: before the receipt (205) and origin (206) tables.
        laptop.db.prepare("DROP TABLE queue_pull_receipts").run();
        laptop.db.prepare("DROP TABLE queue_item_origins").run();
        for (const replyTo of [parent, pushed]) {
          const res = await localCreate(`${replyTo}-r`, { "X-OpenRig-Session": "orch@rig-a" }, { ...reply, body: "a reply", replyTo });
          expect(res.status).toBe(201);
          const out = (await res.json()) as { qitemId: string; replyTo: string | null };
          expect(out.replyTo).toBe(replyTo);
          expect(laptop.repo.getById(out.qitemId)?.replyTo).toBe(replyTo);
        }
        // A relay's update naming that row: the relay side's checks read no receipt or origin table, as on main.
        const res = await push(`${pushed}-relay-r`, { ...reply, body: "relay's reply", replyTo: pushed }, "host-laptop");
        expect(res.status).toBe(201);
        expect(((await res.json()) as { replyTo: string | null }).replyTo).toBe(pushed);
      });

      it("on a database from before migration 214, a push receipt has no kind: the relay side links nothing for its id", async () => {
        const db = new Database(":memory:");
        migrate(db, ALL_MIGRATIONS.filter((m) => m.name !== "214_queue_pull_receipt_kind.sql"));
        const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
        const moved = (await repo.create({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "moved work", nudge: false } as never)).qitemId;
        db.prepare("INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at) VALUES (?, '', 'qitem-legacy-original', 'sha256:payload', 'host-laptop', '2026-12-07T00:00:00.000Z')").run(moved);
        expect(await as("host-laptop", () => resolvePulledReference(db, "qitem-legacy-original", "host-laptop"))).toBeNull();
        expect(await as("host-laptop", () => senderLocalItem(db, "qitem-legacy-original", "host-laptop", false))).toBeNull();
        expect(await as("host-laptop", () => senderLocalItem(db, "qitem-legacy-original", "host-laptop", true))).toMatchObject({ localQitemId: moved });
        db.close();
      });
    });

    it("a reference under this host's own id is read on a database from before migration 214", async () => {
      const db = new Database(":memory:");
      migrate(db, ALL_MIGRATIONS.filter((m) => m.name !== "214_queue_pull_receipt_kind.sql"));
      expect(await as("h1", () => resolvePulledReference(db, "qitem-none", "h1"))).toBeNull();
      db.close();
    });

    it("a receipt from before migration 214 is still read, and has no seat receipt", () => {
      const db = new Database(":memory:");
      migrate(db, ALL_MIGRATIONS.filter((m) => m.name !== "214_queue_pull_receipt_kind.sql"));
      db.prepare("INSERT INTO queue_pull_receipts (local_qitem_id, sender_entry, remote_qitem_id, digest, sender_host_id, accepted_at) VALUES ('l1', '', 'r1', 'd', 'h1', '2026-12-07T00:00:00.000Z')").run();
      expect(getPullReceipt(db, "h1", "r1")).toMatchObject({ localQitemId: "l1", createKind: null });
      expect(getPullReceipt(db, "h1", "r1", true)).toBeNull();
      db.close();
    });

    // A receipt written before receipts recorded which create made it: it may be the seat's or a relay's. Both creates keep
    // today's rule against it, with no new refusal, and say the match couldn't be checked.
    describe("a receipt from before receipts had a kind", () => {
      const unkind = (id: string) => laptop.db.prepare("UPDATE queue_pull_receipts SET create_kind = NULL WHERE remote_qitem_id = ?").run(id);

      it.each([["the seat's create", "local"], ["the relay", "relay"]] as const)("%s's own retry is answered from it, and says so", async (_label, kind) => {
        const id = `qitem-self-unkinded-${kind}`;
        expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const send = kind === "local" ? () => local(id) : () => relayed(id);
        const moved = (await (await send()).json()) as Created;
        expect(moved.qitemId).not.toBe(id);
        unkind(id);
        const res = await send();
        expect(res.status).toBe(201);
        const retry = (await res.json()) as Created;
        expect(retry.qitemId).toBe(moved.qitemId);
        expect(codes(retry)).toContain("push_origin_unchecked");
        expect(rows()).toBe(2);
      });

      it.each([["the seat's create meets a relay's", "relay", "local"], ["a relay meets a seat's", "local", "relay"]] as const)(
        "%s: today's rule refuses it as before, the refusal says the match couldn't be checked, and nothing is written",
        async (_label, made, then) => {
          const id = `qitem-self-unkinded-${made}-then-${then}`;
          expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
          const send = { local: () => local(id), relay: () => relayed(id) };
          expect((await send[made]()).status).toBe(201);
          unkind(id);
          const res = await send[then]();
          expect(res.status).toBe(409);
          const out = (await res.json()) as { error: string; message: string };
          expect(out.error).toBe("qitem_id_reuse");
          expect(out.message).toContain("couldn't be checked");
          expect(rows()).toBe(2);
        },
      );

      // A pull receipt never records a kind, so for a seat's create under this host's id it is an unclassified record too:
      // the create follows it, as on main, and the answer says the match couldn't be checked, for either payload.
      it.each([["the same payload: its item, with the advisory", "local work"], ["another payload: main's conflict, with the sentence", "changed work"]] as const)(
        "a seat's create beside a pull receipt under this host's id, %s", async (_label, body) => {
          const id = `qitem-self-pull-receipt-${body.split(" ")[0]}`;
          expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
          const moved = (await (await local(id)).json()) as Created;
          expect(moved.qitemId).not.toBe(id);
          laptop.db.prepare("UPDATE queue_pull_receipts SET sender_entry = 'entry-1', create_kind = NULL WHERE remote_qitem_id = ? AND local_qitem_id = ?").run(id, moved.qitemId);
          const res = await local(id, body);
          if (body === "local work") {
            expect(res.status).toBe(201);
            expect(res.headers.get("X-OpenRig-Queue-Created")).toBe("0");
            const answer = (await res.json()) as Created;
            expect(answer.qitemId).toBe(moved.qitemId);
            expect(codes(answer)).toContain("push_origin_unchecked");
          } else {
            expect(res.status).toBe(409);
            const out = (await res.json()) as { error: string; message: string };
            expect(out.error).toBe("pull_receipt_conflict");
            expect(out.message).toContain(originUncheckedMessage(id));
          }
          expect(rows()).toBe(2);
        },
      );

      // A relay naming this host follows a pull receipt too, as on main, with nothing added: the unchecked note is a seat's.
      it("a relay beside a pull receipt under this host's id gets its item with no unchecked note", async () => {
        const id = "qitem-self-pull-receipt-relay";
        expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const moved = (await (await relayed(id)).json()) as Created;
        expect(moved.qitemId).not.toBe(id);
        laptop.db.prepare("UPDATE queue_pull_receipts SET sender_entry = 'entry-1', create_kind = NULL WHERE remote_qitem_id = ? AND local_qitem_id = ?").run(id, moved.qitemId);
        const res = await relayed(id);
        expect(res.status).toBe(201);
        expect(res.headers.get("X-OpenRig-Queue-Created")).toBe("0");
        const answer = (await res.json()) as Created;
        expect(answer.qitemId).toBe(moved.qitemId);
        expect(codes(answer)).not.toContain("push_origin_unchecked");
        expect(rows()).toBe(2);
      });

      it("an erased or missing item behind it: the refusal says the match couldn't be checked", async () => {
        const id = "qitem-self-unkinded-gone";
        expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const moved = (await (await local(id)).json()) as Created;
        unkind(id);
        laptop.db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(moved.qitemId);
        const res = await local(id);
        expect(res.status).toBe(409);
        const out = (await res.json()) as { error: string; message: string };
        expect(out.error).toBe("pull_receipt_conflict");
        expect(out.message).toContain("couldn't be checked");
      });
    });

    // #4658 review (7510125911): an older receipt beside a relay's row adds no refusal, and a lost create's read-back never
    // confirms from the other create's row or from a record from before the two were told apart.
    describe("what an older receipt and a lost create's read-back keep", () => {
      // A relay's row under the id, and its retry that an earlier build moved to a new id, with a receipt without a kind.
      const legacyMovedRelay = async (id: string) => {
        expect((await relayed(id)).status).toBe(201);
        const digest = (laptop.db.prepare("SELECT digest FROM queue_item_origins WHERE qitem_id = ?").get(id) as { digest: string }).digest;
        laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
        const moved = (await (await relayed(id)).json()) as Created;
        expect(moved.qitemId).not.toBe(id);
        laptop.db.prepare("UPDATE queue_item_origins SET digest = ? WHERE qitem_id = ?").run(digest, id);
        unkindAll(id);
        return moved.qitemId;
      };

      it.each([["erased", true], ["missing", false]] as const)(
        "a seat's create beside a relay's row and an older receipt without a kind whose item is %s keeps today's answer, with the note",
        async (_label, erase) => {
          const id = `qitem-self-legacy-relay-${erase ? "erased" : "missing"}`;
          const moved = await legacyMovedRelay(id);
          if (erase) await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: moved, action: "delete" }] } });
          else laptop.db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(moved);
          const before = rows();
          // Today's answer is the ordinary retry rule against the row under the id: other work there is refused as reuse.
          const res = await local(id);
          expect(res.status).toBe(409);
          const out = (await res.json()) as { error: string; message: string };
          expect(out.error).toBe("qitem_id_reuse");
          expect(out.message).toContain("couldn't be checked");
          expect(laptop.repo.getById(id)?.body).toBe("relayed work");
          expect(rows()).toBe(before);
        },
      );

      it("a seat's reply beside that relay's row and older receipt goes where its create goes: the row under the id", async () => {
        const id = "qitem-self-legacy-relay-reply";
        const moved = await legacyMovedRelay(id);
        const res = await localCreate(`${id}-r`, { "X-OpenRig-Session": "orch@rig-a" }, { destinationSession: "human-founder@external", humanIntent: "update",
          summary: "Status", evidenceRef: "/proof.md", body: "a reply", replyTo: id });
        expect(res.status).toBe(201);
        const reply = (await res.json()) as { replyTo: string | null };
        expect(reply.replyTo).toBe(id);
        expect(reply.replyTo).not.toBe(moved);
      });

      const readBack = (id: string, side?: string) => as("host-laptop", () => laptop.app.request(
        `/api/queue/by-sender/${id}?sender=host-laptop${side === undefined ? "" : `&side=${side}`}`, {}, LOCAL));

      it("a lost seat create isn't confirmed from a relay's row, nor a lost relay create from a seat's row", async () => {
        expect((await relayed("qitem-rb-relay-only")).status).toBe(201);
        expect((await local("qitem-rb-seat-only")).status).toBe(201);
        for (const [id, other, own] of [["qitem-rb-relay-only", "seat", "relay"], ["qitem-rb-seat-only", "relay", "seat"]] as const) {
          const refused = await readBack(id, other);
          expect(refused.status).toBe(404);
          expect(await refused.json()).toMatchObject({ error: "qitem_not_found", rowUnderId: "other-side", sideApplied: other });
          const mine = await readBack(id, own);
          expect(mine.status).toBe(200);
          // The answer says which side it read back, so a caller can tell it from a daemon that ignores `side`.
          expect(await mine.json()).toMatchObject({ qitemId: id, senderQitemId: id, sideApplied: own });
        }
      });

      it("a read-back for either side never confirms from a record from before the two creates were told apart", async () => {
        expect((await local("qitem-rb-unknown-row")).status).toBe(201);
        laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run("qitem-rb-unknown-row");
        await legacyMovedRelay("qitem-rb-legacy-receipt");
        for (const id of ["qitem-rb-unknown-row", "qitem-rb-legacy-receipt"]) {
          for (const side of ["seat", "relay"]) {
            const res = await readBack(id, side);
            expect(res.status).toBe(404);
            expect(await res.json()).toMatchObject({ error: "qitem_not_found", rowUnderId: "unchecked", sideApplied: side });
          }
        }
      });

      // #4658 follow-up: a seat's moved item whose receipt is from before receipts had a kind doesn't establish whose it is,
      // so a create under its new id and a read-back of that id answer as before, byte for byte.
      it("a seat's moved item with an older receipt without a kind answers a create under its new id and its read-back as before", async () => {
        const id = "qitem-self-legacy-moved-seat";
        expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
        const moved = ((await (await local(id)).json()) as Created).qitemId;
        expect(moved).not.toBe(id);
        unkindAll(id);
        const before = rows();
        const res = await local(moved, "new work under the moved id");
        const out = (await res.json()) as Created;
        expect(out.qitemId).toBe(moved);
        expect(codes(out)).toContain("push_origin_unchecked");
        expect(laptop.repo.getById(moved)?.body).toBe("local work");
        expect(rows()).toBe(before);
        const seatBack = await readBack(moved, "seat");
        expect(seatBack.status).toBe(404);
        expect(await seatBack.text()).toBe(JSON.stringify({ sideApplied: "seat", error: "qitem_not_found", rowUnderId: "unchecked",
          message: `the item under ${moved} here was recorded before this host told a seat's create from a relayed one, so it can't be shown to be this create` }));
        const relayBack = await readBack(moved, "relay");
        expect(relayBack.status).toBe(404);
        expect(await relayBack.text()).toBe(JSON.stringify({ sideApplied: "relay", error: "qitem_not_found",
          message: `no item ${moved} from host-laptop is here`, rowUnderId: "unchecked" }));
      });

      // The moved-item answer is about this host's own row under the id. When the row under the id is another host's moved
      // item and this sender's item is another row, by a receipt without a kind, the answer is about that item: it was
      // recorded before the two creates were told apart.
      it("a seat read-back whose own item is another row by an older receipt says unchecked, even when another host's moved item is under the id", async () => {
        const id = "qitem-self-legacy-own-elsewhere";
        expect((await local(id)).status).toBe(201);
        const theirs = (await (await push(id, { body: "other host's work" }, "host-sender")).json()) as Created;
        const moved = theirs.qitemId;
        expect(moved).not.toBe(id);
        const mine = (await (await local(moved, "new work under the moved id")).json()) as Created;
        expect(new Set([id, moved, mine.qitemId]).size).toBe(3);
        unkindAll(moved);
        const back = await readBack(moved, "seat");
        expect(back.status).toBe(404);
        expect(await back.json()).toMatchObject({ error: "qitem_not_found", rowUnderId: "unchecked", sideApplied: "seat" });
      });

      it("a read-back that names no side answers as before; an unknown side is refused", async () => {
        expect((await relayed("qitem-rb-no-side")).status).toBe(201);
        const res = await readBack("qitem-rb-no-side");
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body).toMatchObject({ qitemId: "qitem-rb-no-side" });
        expect("sideApplied" in body).toBe(false);
        expect((await readBack("qitem-rb-no-side", "both")).status).toBe(400);
      });

      it("a read-back with a side for another host's item applies no side, and says so (sideApplied null)", async () => {
        expect((await push("qitem-rb-other-host")).status).toBe(201);
        const res = await as("host-laptop", () => laptop.app.request(`/api/queue/by-sender/qitem-rb-other-host?sender=host-sender&side=relay`, {}, LOCAL));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ qitemId: "qitem-rb-other-host", senderQitemId: "qitem-rb-other-host", sideApplied: null });
      });

      // #4658 follow-up (maintainer 7597739853, items 1 and 2): a relay's create under the id of a row without a digest
      // moves, with a relay receipt. That receipt says whose the moved item is, so the relay side reaches it, whatever
      // the row beside it is: its read-back, its reply and lineage, and a reply pulled from this host's own id in either
      // order. The seat side still never confirms from the row without a digest.
      it("a relay's moved item beside a row without a digest: the relay side's read-back, reply and lineage reach it", async () => {
        const id = "qitem-rb-unknown-row-relay";
        expect((await local(id)).status).toBe(201);
        laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
        const theirs = (await (await relayed(id)).json()) as Created;
        expect(theirs.qitemId).not.toBe(id);
        const res = await readBack(id, "relay");
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ qitemId: theirs.qitemId, senderQitemId: id, sideApplied: "relay" });
        const seat = await readBack(id, "seat");
        expect(seat.status).toBe(404);
        expect(await seat.json()).toMatchObject({ error: "qitem_not_found", rowUnderId: "unchecked", sideApplied: "seat" });
        const reply = await push(`${id}-r`, { destinationSession: "human-founder@external", humanIntent: "update", summary: "Status",
          evidenceRef: "/proof.md", body: "relay's reply", replyTo: id, chainOfRecord: [id] }, "host-laptop");
        expect(reply.status).toBe(201);
        expect(await reply.json()).toMatchObject({ replyTo: theirs.qitemId, chainOfRecord: [theirs.qitemId] });
        expect(((await (await relayed(id)).json()) as Created).qitemId).toBe(theirs.qitemId);
      });

      it.each(["before", "after"] as const)(
        "a reply pulled from this host's own id %s the relay's create beside a row without a digest is linked to its moved item", async (order) => {
          const id = `qitem-rb-unknown-row-pulled-${order}`;
          expect((await local(id)).status).toBe(201);
          laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
          const pull = async () => outcome(await acceptFrom("dell", `${id}-r`, { ...BASE, destinationSession: "human-founder@external",
            humanIntent: "update", summary: "Status", evidenceRef: "/proof.md", body: "pulled reply", replyTo: id }, "host-laptop"));
          const early = order === "before" ? await pull() : null;
          const theirs = (await (await relayed(id)).json()) as Created;
          expect(theirs.qitemId).not.toBe(id);
          const out = early ?? await pull();
          expect(out.outcome).toBe("accepted");
          expect(laptop.repo.getById(out.localQitemId!)?.replyTo).toBe(theirs.qitemId);
          expect(await as("host-laptop", () => resolvePulledReference(laptop.db, id, "host-laptop"))).toBe(theirs.qitemId);
        },
      );

      // A pull from an entry that reports this host's own id is on the relay side: its own receipt for the id names its
      // item beside a row without a digest too. The pull comes first; the row under the id is then an older build's, with
      // this host as origin and no digest.
      it("a pull's own item beside a row without a digest: a later pulled reply and the relay side's read-back reach it", async () => {
        const id = "qitem-rb-unknown-row-pull";
        const pulled = await outcome(await acceptFrom("dell", id, { ...BASE, body: "pulled work" }, "host-laptop"));
        expect(pulled.outcome).toBe("accepted");
        expect(pulled.localQitemId).not.toBe(id);
        await laptop.repo.create({ sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "older work", nudge: false, qitemId: id } as never);
        laptop.db.prepare("INSERT INTO queue_item_origins (qitem_id, sender_host_id, digest, recorded_at) VALUES (?, 'host-laptop', NULL, '2026-12-07T00:00:00.000Z')").run(id);
        const reply = await outcome(await acceptFrom("dell", `${id}-r`, { ...BASE, destinationSession: "human-founder@external",
          humanIntent: "update", summary: "Status", evidenceRef: "/proof.md", body: "pulled reply", replyTo: id }, "host-laptop"));
        expect(reply.outcome).toBe("accepted");
        expect(laptop.repo.getById(reply.localQitemId!)?.replyTo).toBe(pulled.localQitemId);
        const res = await readBack(id, "relay");
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ qitemId: pulled.localQitemId, senderQitemId: id, sideApplied: "relay" });
      });
    });

    it("a seat's own row with no origin digest (an older build's) keeps today's rule for the seat's retry, and says so", async () => {
      const id = "qitem-self-seat-unknown";
      expect((await local(id)).status).toBe(201);
      laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
      const res = await local(id);
      expect(res.status).toBe(201);
      const out = (await res.json()) as Created;
      expect(out).toMatchObject({ qitemId: id, body: "local work" });
      expect(codes(out)).toContain("push_origin_unchecked");
      expect(rows()).toBe(1);
    });

    it("a seat's create moved to a new id behind another sender's row is never taken for a relay's row", async () => {
      const id = "qitem-self-behind-other";
      expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const mine = (await (await local(id)).json()) as Created;
      expect(mine).toMatchObject({ body: "local work", senderQitemId: id });
      const res = await relayed(mine.qitemId);
      expect(res.status).toBe(201);
      const theirs = (await res.json()) as Created;
      expect(theirs.qitemId).not.toBe(mine.qitemId);
      expect(laptop.repo.getById(mine.qitemId)?.body).toBe("local work");
      expect(rows()).toBe(3);
    });

    // Databases from before this change: a seat's create moved behind another sender's row recorded a payload digest, and a
    // relay's retry was moved to a new id with a receipt. Neither changes meaning after the upgrade.
    it("before the upgrade, a seat's moved create recorded a payload digest: a relay naming its id still isn't matched to it", async () => {
      const id = "qitem-self-old-moved-seat";
      expect((await push(id, { body: "other host's work" }, "host-sender")).status).toBe(201);
      const mine = (await (await local(id)).json()) as Created;
      laptop.db.prepare("UPDATE queue_item_origins SET digest = 'sha256:recorded-by-an-earlier-build' WHERE qitem_id = ?").run(mine.qitemId);
      const theirs = (await (await relayed(mine.qitemId)).json()) as Created;
      expect(theirs.qitemId).not.toBe(mine.qitemId);
      expect(laptop.repo.getById(mine.qitemId)?.body).toBe("local work");
      expect(rows()).toBe(3);
    });

    it("before the upgrade, a relay's retry moved to a new id with a receipt: the next retry still finds that row", async () => {
      const id = "qitem-self-old-relay-receipt";
      expect((await relayed(id)).status).toBe(201);
      // An earlier build moved the identical retry to a new id: replay that with the origin's digest withheld, then put it back.
      const digest = (laptop.db.prepare("SELECT digest FROM queue_item_origins WHERE qitem_id = ?").get(id) as { digest: string }).digest;
      laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
      const moved = (await (await relayed(id)).json()) as Created;
      expect(moved.qitemId).not.toBe(id);
      laptop.db.prepare("UPDATE queue_item_origins SET digest = ? WHERE qitem_id = ?").run(digest, id);
      const retry = (await (await relayed(id)).json()) as Created;
      expect(retry.qitemId).toBe(moved.qitemId);
      expect(rows()).toBe(2);
    });

    // A row whose origin was recorded without a digest (an older build's, carried over by migration): the relay's create
    // keeps today's rule, with no new refusal, and the answer says the match couldn't be checked.
    it("an older row with no origin digest: the relay's create arrives under a new id, as today, and says the match couldn't be checked", async () => {
      const id = "qitem-self-unknown";
      expect((await relayed(id)).status).toBe(201);
      laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = ?").run(id);
      const res = await relayed(id);
      expect(res.status).toBe(201);
      const out = (await res.json()) as Created;
      expect(out.qitemId).not.toBe(id);
      expect(codes(out)).toContain("push_origin_unchecked");
      expect(rows()).toBe(2);
      // Its retry is answered by its own receipt, which has a kind: the match is checked, and the answer doesn't say otherwise.
      const retry = (await (await relayed(id)).json()) as Created;
      expect(retry.qitemId).toBe(out.qitemId);
      expect(codes(retry)).not.toContain("push_origin_unchecked");
    });
  });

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
      // #4345: the adoption wrote this sender's receipt for the pushed row, once.
      expect(laptop.db.prepare("SELECT local_qitem_id, sender_entry, remote_qitem_id, sender_host_id FROM queue_pull_receipts").all())
        .toEqual([{ local_qitem_id: "qitem-same-1", sender_entry: entry, remote_qitem_id: "qitem-same-1", sender_host_id: "host-sender" }]);
    });

    it("the adoption's receipt and the link of an earlier reply commit together, or neither does", async () => {
      const parentId = "qitem-qa-atomic-parent";
      const replyId = "qitem-qa-atomic-reply";
      const reply = await outcome(await accept("other", replyId, {
        ...BASE, qitemId: replyId, destinationSession: "human-founder@external",
        humanIntent: "update", summary: "Status", evidenceRef: "/proof.md", replyTo: parentId,
      }));
      expect(reply.outcome).toBe("accepted");
      const waitRow = laptop.db.prepare("SELECT * FROM queue_pull_unresolved_replies WHERE local_qitem_id = ?").get(reply.localQitemId!);
      const failLink = () => laptop.db.exec(`CREATE TRIGGER fail_qa_link BEFORE UPDATE OF reply_to ON queue_items
        WHEN NEW.reply_to = 'qitem-qa-atomic-parent' BEGIN SELECT RAISE(ABORT, 'test link failure'); END`);
      // The push of the parent under its own id: its row, its origin and the link commit together, or none does.
      failLink();
      expect((await push(parentId)).status).toBe(500);
      expect(laptop.repo.getById(parentId)).toBeNull();
      expect(laptop.db.prepare("SELECT 1 FROM queue_item_origins WHERE qitem_id = ?").get(parentId)).toBeUndefined();
      expect(laptop.repo.getById(reply.localQitemId!)?.replyTo).toBeNull();
      expect(laptop.db.prepare("SELECT * FROM queue_pull_unresolved_replies WHERE local_qitem_id = ?").get(reply.localQitemId!)).toEqual(waitRow);
      // The pushed row without the link, as an earlier build left it, with the reply's wait as the upgrade restores it:
      // the pull that adopts the row writes its receipt and the link together, or neither.
      laptop.db.exec("DROP TRIGGER fail_qa_link");
      laptop.db.exec("DROP TABLE queue_pull_unresolved_replies; DELETE FROM schema_migrations WHERE name LIKE '208_queue_pull_unresolved_replies%'");
      expect((await push(parentId)).status).toBe(201);
      migrate(laptop.db, ALL_MIGRATIONS);
      expect(laptop.db.prepare("SELECT * FROM queue_pull_unresolved_replies WHERE local_qitem_id = ?").get(reply.localQitemId!)).toEqual(waitRow);
      failLink();
      const create = { ...PUSHED, qitemId: parentId };
      expect((await accept("dell", parentId, create)).status).toBe(500);
      expect(laptop.db.prepare("SELECT 1 FROM queue_pull_receipts WHERE remote_qitem_id = ?").get(parentId)).toBeUndefined();
      expect(laptop.repo.getById(reply.localQitemId!)?.replyTo).toBeNull();
      laptop.db.exec("DROP TRIGGER fail_qa_link");
      expect(await outcome(await accept("dell", parentId, create))).toMatchObject({ outcome: "already-accepted", localQitemId: parentId });
      expect(laptop.repo.getById(reply.localQitemId!)?.replyTo).toBe(parentId);
    });

    // #4345: the acknowledgement of an adopted push is lost, and the pushed row is erased before the next pull.
    it("pushed, then pulled, then the row erased before the acknowledgement commits: the next pull is still already-accepted", async () => {
      expect((await push("qitem-same-3")).status).toBe(201);
      const create = { ...PUSHED, qitemId: "qitem-same-3" };
      expect(await outcome(await acceptFrom("dell", "qitem-same-3", create, "host-sender"))).toEqual({ outcome: "already-accepted", localQitemId: "qitem-same-3" });
      const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-same-3", action: "delete" }] } });
      expect(report.error).toBeUndefined();
      expect(rows()).toBe(0);
      const again = await acceptFrom("dell", "qitem-same-3", create, "host-sender");
      expect(again.status).toBe(200);
      expect(await outcome(again)).toEqual({ outcome: "already-accepted", localQitemId: "qitem-same-3" });
      // Nothing of the erased row came back.
      expect(rows()).toBe(0);
      expect(receipts()).toBe(1);
      // A changed payload under that receipt is still a conflict, and an answer for a payload that was never adopted
      // writes no receipt.
      expect((await acceptFrom("dell", "qitem-same-3", { ...create, body: "changed words" }, "host-sender")).status).toBe(409);
      expect((await push("qitem-same-4")).status).toBe(201);
      expect((await acceptFrom("dell", "qitem-same-4", { ...PUSHED, qitemId: "qitem-same-4", body: "changed words" }, "host-sender")).status).toBe(409);
      expect(receipts()).toBe(1);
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
    ])("pulled, then pushed by the same sender with %s: the push resolves to the pulled item, one row", async (_label, source) => {
      // The sender's staged copy and its later push are the same create: the same body and provenance.
      const pulled = await outcome(await acceptFrom("dell", "qitem-same-3", { ...PUSHED, sourceSession: source, qitemId: "qitem-same-3" }, "host-sender"));
      expect(pulled.outcome).toBe("accepted");
      const late = await push("qitem-same-3", { sourceSession: source }, "host-sender");
      expect(late.status).toBe(201);
      expect(late.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      expect(await late.json()).toMatchObject({ qitemId: pulled.localQitemId, senderQitemId: "qitem-same-3" });
      expect(rows()).toBe(1);
    });

    it("pulled, then pushed by the same sender with another payload: a conflict, refused before anything is written, one row", async () => {
      const pulled = await outcome(await acceptFrom("dell", "qitem-same-7", { ...PUSHED, qitemId: "qitem-same-7" }, "host-sender"));
      const late = await push("qitem-same-7", { body: "other work" }, "host-sender");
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
      const pulled = await outcome(await acceptFrom("dell", "qitem-ind-1", { ...PUSHED, qitemId: "qitem-ind-1" }, "host-sender"));
      expect(pulled.outcome).toBe("accepted");
      expect(pulled.localQitemId).not.toBe("qitem-ind-1");
      expect(pulled.possibleDuplicateOf).toBeUndefined();
      expect(rows()).toBe(2);
    });

    it("pulled from one daemon, then pushed by another: the push keeps its id, nothing reported", async () => {
      // Equal id, payload and displayed source: only the sending daemon differs.
      expect((await outcome(await acceptFrom("dell", "qitem-ind-2", { ...PUSHED, qitemId: "qitem-ind-2" }, "host-sender"))).outcome).toBe("accepted");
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

    // #3269, maintainer item 1: independent senders' work both arrives. A pushed row keeps its sender's id; a second
    // sender's push under that id moves to a new local id here, recorded with a receipt, and the answer says so.
    const arrivedBeside = async (res: Response, senderId: string, code: "qitem_id_reassigned" | "possible_duplicate") => {
      expect(res.status).toBe(201);
      expect(res.headers.get("X-OpenRig-Queue-Created")).toBe("1");
      const json = await res.json() as { qitemId: string; senderQitemId?: string; advisories?: Array<{ code: string; message: string }> };
      expect(json.qitemId).not.toBe(senderId);
      expect(json.senderQitemId).toBe(senderId);
      expect(json.advisories?.map((a) => a.code)).toContain(code);
      return json.qitemId;
    };

    function beforeNextCreate(change: () => Promise<void>): void {
      const create = QueueRepository.prototype.create;
      vi.spyOn(laptop.repo, "create").mockImplementationOnce(async (...args) => {
        // The route has chosen an ID. Commit the competing request before this write starts its transaction.
        await change();
        setSelfHostId("host-laptop");
        return create.apply(laptop.repo, args);
      });
    }

    it("rechecks a push decision if another sender takes the ID before the write", async () => {
      const id = "qitem-push-decision-once";
      beforeNextCreate(async () => {
        const other = await push(id, { body: "competing work" }, "host-elsewhere");
        expect(other.status).toBe(201);
        expect(await other.json()).toMatchObject({ qitemId: id });
      });

      const localId = await arrivedBeside(await push(id), id, "qitem_id_reassigned");
      expect(laptop.repo.getById(id)).toMatchObject({ body: "competing work" });
      expect(laptop.repo.getById(localId)).toMatchObject({ body: BASE.body });
      expect(rows()).toBe(2);
      expect(laptop.db.prepare("SELECT local_qitem_id, remote_qitem_id, sender_host_id FROM queue_pull_receipts").all())
        .toEqual([{ local_qitem_id: localId, remote_qitem_id: id, sender_host_id: "host-sender" }]);
    });

    it("refuses a second push decision change without a partial write", async () => {
      const id = "qitem-push-decision-twice";
      const snapshot = () => ({
        rows: laptop.db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all(),
        origins: laptop.db.prepare("SELECT * FROM queue_item_origins ORDER BY qitem_id").all(),
        receipts: laptop.db.prepare("SELECT * FROM queue_pull_receipts ORDER BY local_qitem_id").all(),
        transitions: laptop.db.prepare("SELECT * FROM queue_transitions ORDER BY transition_id").all(),
        outbox: laptop.db.prepare("SELECT * FROM outbox_entries ORDER BY outbox_id").all(),
        events: laptop.db.prepare("SELECT * FROM events ORDER BY seq").all(),
      });
      type Snapshot = ReturnType<typeof snapshot>;
      let firstAttempt: { before: Snapshot; after: Snapshot } | undefined;
      let committed: Snapshot | undefined;
      laptop.repo.attachOutbox(new OutboxHandler(laptop.db));
      beforeNextCreate(async () => {
        const other = await push(id, { body: "competing work" }, "host-elsewhere");
        expect(other.status).toBe(201);
        const beforeFirstAttempt = snapshot();
        beforeNextCreate(async () => {
          firstAttempt = { before: beforeFirstAttempt, after: snapshot() };
          const accepted = await acceptFrom("dell", id, { ...PUSHED, qitemId: id, nudge: true }, "host-sender");
          expect(accepted.status).toBe(200);
          expect(await outcome(accepted)).toMatchObject({ outcome: "accepted" });
          committed = snapshot();
        });
      });

      const refused = await push(id, { nudge: true });
      expect(refused.status).toBe(409);
      expect(refused.headers.get("X-OpenRig-Queue-Created")).toBeNull();
      expect(await refused.json()).toMatchObject({ error: "qitem_id_held", message: expect.stringContaining("changed hands") });
      expect(firstAttempt).toBeDefined();
      expect(firstAttempt?.after).toEqual(firstAttempt?.before);
      expect(committed).toMatchObject({
        rows: expect.arrayContaining([expect.objectContaining({ qitem_id: id })]),
        receipts: [expect.objectContaining({ remote_qitem_id: id, sender_host_id: "host-sender" })],
      });
      const { events, ...saved } = snapshot();
      expect({ ...saved, events: events.slice(0, -1) }).toEqual(committed);
      expect(events.at(-1)).toMatchObject({
        type: "queue.create_refused",
        payload: expect.stringContaining('"reason":"qitem_id_held"'),
      });
    });

    it.each([
      ["with equal content", {}],
      ["with other endpoints", { destinationSession: "qa@rig-b" }],
    ])("two senders push one id %s: both arrive, the second under its own id here, the first row unchanged", async (_label, change) => {
      expect((await push("qitem-held-1")).status).toBe(201);
      const before = laptop.repo.getById("qitem-held-1");
      const second = await arrivedBeside(await push("qitem-held-1", change, "host-elsewhere"), "qitem-held-1", "qitem_id_reassigned");
      expect(laptop.repo.getById("qitem-held-1")).toEqual(before);
      expect(laptop.db.prepare("SELECT sender_host_id FROM queue_item_origins WHERE qitem_id = 'qitem-held-1'").get()).toEqual({ sender_host_id: "host-sender" });
      expect(laptop.db.prepare("SELECT local_qitem_id, sender_entry, sender_host_id FROM queue_pull_receipts WHERE remote_qitem_id = 'qitem-held-1'").all())
        .toEqual([{ local_qitem_id: second, sender_entry: "", sender_host_id: "host-elsewhere" }]);
      expect(rows()).toBe(2);
      // Each sender's retry finds its own item: one item each.
      const retry = await push("qitem-held-1", change, "host-elsewhere");
      expect(retry.status).toBe(201);
      expect(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      expect(await retry.json()).toMatchObject({ qitemId: second, senderQitemId: "qitem-held-1" });
      const firstRetry = await push("qitem-held-1");
      expect(await firstRetry.json()).toMatchObject({ qitemId: "qitem-held-1" });
      expect(rows()).toBe(2);
    });

    it.each([
      ["a push with no relay after a known sender's push", "possible_duplicate" as const,
        async () => { expect((await push("qitem-held-2")).status).toBe(201); return push("qitem-held-2", {}, null); }],
      ["a proven local create after a push", "qitem_id_reassigned" as const,
        async () => { expect((await push("qitem-held-2")).status).toBe(201); return localCreate("qitem-held-2", { "X-OpenRig-Session": "orch@rig-a" }); }],
      ["a push relayed under this host's own id after a proven local create", "qitem_id_reassigned" as const, async () => {
        expect((await localCreate("qitem-held-2", { "X-OpenRig-Session": "orch@rig-a" })).status).toBe(201);
        return push("qitem-held-2", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "other work" }, "host-laptop");
      }],
    ])("%s under the same id: both arrive, two rows", async (_label, code, run) => {
      await arrivedBeside(await run(), "qitem-held-2", code);
      expect(rows()).toBe(2);
    });

    it("a caller on this machine whose sender isn't proven keeps today's rule: refused against a row with a recorded sender", async () => {
      expect((await push("qitem-held-3")).status).toBe(201);
      // No session header and no relay, from a loopback peer: this host's own caller (the MCP HTTP adapter, say).
      const res = await localCreate("qitem-held-3", {});
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "qitem_id_held" });
      expect(rows()).toBe(1);
    });

    // Maintainer review 7338519382, item 3: a seat's create records this host as the row's sender; a local retry of it
    // without a proven sender reaches main's retry rule, not qitem_id_held.
    it("a local caller with no seat header retrying a seat's create here gets main's retry rule", async () => {
      expect((await localCreate("qitem-held-4", { "X-OpenRig-Session": "orch@rig-a" })).status).toBe(201);
      expect(laptop.db.prepare("SELECT sender_host_id, digest FROM queue_item_origins WHERE qitem_id = 'qitem-held-4'").get())
        .toEqual({ sender_host_id: "host-laptop", digest: LOCAL_CREATE_ORIGIN_DIGEST });
      const retry = await localCreate("qitem-held-4", {});
      expect(retry.status).toBe(201);
      expect(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      expect(await retry.json()).toMatchObject({ qitemId: "qitem-held-4", sourceSession: "orch@rig-a", body: "local work" });
      const moved = await localCreate("qitem-held-4", {}, { destinationSession: "lead@rig-b" });
      expect(moved.status).toBe(409);
      expect(await moved.json()).toMatchObject({ error: "qitem_id_reuse" });
      expect(rows()).toBe(1);
    });

    // Only a seat's create here is this host's own work: a row relayed under this host's id (tagged or not), or an origin
    // recorded without a digest (an unpublished build's, carried over by migration 206), keeps today's refusal.
    it.each([
      ["a row relayed under this host's own id", () => push("qitem-held-5", { sourceSession: "orch@rig-a" }, "host-laptop")],
      ["an untagged row relayed under this host's own id", () => push("qitem-held-5", { sourceSession: "orch@rig-a", tags: [] }, "host-laptop")],
      ["a seat's create whose origin was migrated without a digest", async () => {
        const res = await localCreate("qitem-held-5", { "X-OpenRig-Session": "orch@rig-a" });
        laptop.db.prepare("UPDATE queue_item_origins SET digest = NULL WHERE qitem_id = 'qitem-held-5'").run();
        return res;
      }],
    ])("a local caller with no seat header still gets qitem_id_held for %s", async (_label, first) => {
      expect((await first()).status).toBe(201);
      expect(laptop.db.prepare("SELECT sender_host_id FROM queue_item_origins WHERE qitem_id = 'qitem-held-5'").get()).toEqual({ sender_host_id: "host-laptop" });
      const res = await localCreate("qitem-held-5", {});
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "qitem_id_held" });
      expect(rows()).toBe(1);
    });

    describe("a sender's item moved to its own id here: read-back, by-id paths and links", () => {
      const reassigned = async (id: string) => {
        expect((await push(id)).status).toBe(201);
        const res = await push(id, {}, "host-elsewhere");
        return ((await res.json()) as { qitemId: string }).qitemId;
      };
      const get = (path: string) => as("host-laptop", () => laptop.app.request(path, {}, LOCAL));

      it("by-sender read-back answers each sender's own item; another sender or none is a 404", async () => {
        const second = await reassigned("qitem-rb-1");
        expect(await (await get("/api/queue/by-sender/qitem-rb-1?sender=host-elsewhere")).json()).toMatchObject({ qitemId: second, senderQitemId: "qitem-rb-1" });
        expect(await (await get("/api/queue/by-sender/qitem-rb-1?sender=host-sender")).json()).toMatchObject({ qitemId: "qitem-rb-1", senderQitemId: "qitem-rb-1" });
        expect((await get("/api/queue/by-sender/qitem-rb-1?sender=host-third")).status).toBe(404);
        expect((await get("/api/queue/by-sender/qitem-rb-1")).status).toBe(400);
      });

      // Maintainer review 7338519382, item 4: the sender's moved item, since deleted, is named as gone, with its id kept.
      it("show with the sender says the sender's moved item is no longer on this host once it is gone", async () => {
        const second = await reassigned("qitem-rb-gone");
        const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: second, action: "delete" }] } });
        expect(report.error).toBeUndefined();
        const shown = await get("/api/queue/qitem-rb-gone?sender=host-elsewhere");
        expect(shown.status).toBe(200);
        const body = await shown.json() as { qitemId: string; senderLocalQitemId?: string; advisories?: Array<{ code: string; message: string }> };
        expect(body).toMatchObject({ qitemId: "qitem-rb-gone", senderLocalQitemId: second });
        expect(body.advisories).toEqual([{ code: "qitem_id_reassigned",
          message: `This row is other work here. host-elsewhere's item qitem-rb-gone was ${second} here and is no longer on this host.` }]);
        await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-rb-gone", action: "delete" }] } });
        const missing = await get("/api/queue/qitem-rb-gone?sender=host-elsewhere");
        expect(missing.status).toBe(404);
        expect(await missing.json()).toEqual({ error: "qitem_not_found", localQitemId: second,
          message: `host-elsewhere's item qitem-rb-gone was ${second} here and is no longer on this host` });
      });

      // A waiting show reads the sender's item after the wait: one erased while the read waits is named as gone.
      it("a waiting show with the sender names the sender's moved item as gone when it is erased during the wait", async () => {
        const second = await reassigned("qitem-rb-wait");
        const reading = get("/api/queue/qitem-rb-wait?sender=host-elsewhere&waitSeconds=1");
        // The read is parked on the pending row under the id before the erasure.
        await new Promise((resolve) => setTimeout(resolve, 200));
        await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: second, action: "delete" }] } });
        const shown = await (await reading).json() as { waited?: { outcome: string }; advisories?: Array<{ code: string; message: string }> };
        expect(shown.waited).toMatchObject({ outcome: "timeout" });
        expect(shown.advisories).toEqual([{ code: "qitem_id_reassigned",
          message: `This row is other work here. host-elsewhere's item qitem-rb-wait was ${second} here and is no longer on this host.` }]);
      });

      // Maintainer review 7331158220, item 4: a proven sender whose item moved reaches it, and the answer names the id used.
      it("show with the sender names its own item; update with the sender writes that item and names the id used", async () => {
        const second = await reassigned("qitem-rb-2");
        const shown = await (await get("/api/queue/qitem-rb-2?sender=host-elsewhere")).json() as { qitemId: string; senderLocalQitemId?: string; advisories?: Array<{ code: string }> };
        expect(shown).toMatchObject({ qitemId: "qitem-rb-2", senderLocalQitemId: second });
        expect(shown.advisories?.map((a) => a.code)).toContain("qitem_id_reassigned");
        const before = laptop.repo.getById("qitem-rb-2");
        const update = await as("host-laptop", () => laptop.app.request("/api/queue/qitem-rb-2/update?sender=host-elsewhere", {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-b" },
          body: JSON.stringify({ actorSession: "dev@rig-b", state: "done", closureReason: "no-follow-on", transitionNote: "done by its sender" }),
        }, LOCAL));
        expect(update.status).toBe(200);
        expect(await update.json()).toMatchObject({ qitemId: second, senderQitemId: "qitem-rb-2", state: "done",
          advisories: [expect.objectContaining({ code: "qitem_id_reassigned", localQitemId: second })] });
        expect(laptop.repo.getById("qitem-rb-2")).toEqual(before);
        // Its transitions, read with the sender, are that item's.
        const transitions = await (await get("/api/queue/qitem-rb-2/transitions?sender=host-elsewhere")).json() as Array<{ qitemId: string; transitionNote: string | null }>;
        expect(transitions.every((t) => t.qitemId === second)).toBe(true);
        expect(transitions.map((t) => t.transitionNote)).toContain("done by its sender");
        // The first sender's own row takes its update.
        const own = await as("host-laptop", () => laptop.app.request("/api/queue/qitem-rb-2/update?sender=host-sender", {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-b" },
          body: JSON.stringify({ actorSession: "dev@rig-b", transitionNote: "seen" }),
        }, LOCAL));
        expect(own.status).toBe(200);
      });

      it("a sender whose moved item is gone here: its write is not found, naming that item; the row under the id is unchanged", async () => {
        const second = await reassigned("qitem-rb-6");
        await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: second, action: "delete" }] } });
        const before = laptop.repo.getById("qitem-rb-6");
        const update = await as("host-laptop", () => laptop.app.request("/api/queue/qitem-rb-6/update?sender=host-elsewhere", {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-b" },
          body: JSON.stringify({ actorSession: "dev@rig-b", state: "done", closureReason: "no-follow-on" }),
        }, LOCAL));
        expect(update.status).toBe(404);
        expect(await update.json()).toMatchObject({ error: "qitem_not_found", localQitemId: second });
        expect(laptop.repo.getById("qitem-rb-6")).toEqual(before);
      });

      it("a lineage id from that sender maps to its own item; a reply to its item erased here is delivered without the link, named", async () => {
        const second = await reassigned("qitem-rb-3");
        const child = await push("qitem-rb-child", { chainOfRecord: ["qitem-rb-3", "qitem-other"] }, "host-elsewhere");
        expect(child.status).toBe(201);
        expect(await child.json()).toMatchObject({ chainOfRecord: [second, "qitem-other"] });
        // The first sender's lineage id is its own row under that id.
        expect(await (await push("qitem-rb-child-2", { chainOfRecord: ["qitem-rb-3"] })).json()).toMatchObject({ chainOfRecord: ["qitem-rb-3"] });
        await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: second, action: "delete" }] } });
        // Never read as the other sender's row that holds the id here.
        const orphan = await push("qitem-rb-reply", { replyTo: "qitem-rb-3" }, "host-elsewhere");
        expect(orphan.status).toBe(201);
        const json = await orphan.json() as { replyTo?: string | null; tags: string[] };
        expect(json.replyTo ?? null).toBeNull();
        expect(json.tags).toContain("reply-to-unresolved:qitem-rb-3");
      });

      it("a lineage id whose moved item is gone here keeps naming that item, never the other row under the sender's id", async () => {
        const second = await reassigned("qitem-ch-1");
        await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: second, action: "delete" }] } });
        const child = await push("qitem-ch-child", { chainOfRecord: ["qitem-ch-1"] }, "host-elsewhere");
        expect(await child.json()).toMatchObject({ chainOfRecord: [second] });
      });

      it("a retry of a moved item whose work was erased here is refused (qitem_erased); nothing is made again", async () => {
        const second = await reassigned("qitem-rb-4");
        await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: second, action: "delete" }] } });
        const retry = await push("qitem-rb-4", {}, "host-elsewhere");
        expect(retry.status).toBe(409);
        expect(await retry.json()).toMatchObject({ error: "qitem_erased", localQitemId: second });
        expect(rows()).toBe(1);
      });

      it("an id erased here from another known sender: this sender's push arrives under its own id; the origin's own is refused", async () => {
        laptop.db.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, origin_host_id) VALUES ('qitem-rb-5', '2026-12-01T00:00:00Z', 'test', 'host-sender')").run();
        expect((await push("qitem-rb-5")).status).toBe(409);
        await arrivedBeside(await push("qitem-rb-5", {}, "host-elsewhere"), "qitem-rb-5", "qitem_id_reassigned");
        const unknown = await push("qitem-rb-5", {}, null);
        expect(unknown.status).toBe(409);
        // The origin is known; only this create's sender isn't (maintainer review 7331158220, optional text fix).
        expect(await unknown.json()).toMatchObject({ error: "qitem_erased", message: expect.stringContaining("(erased work from host-sender); this create's sender is unknown") });
        expect(rows()).toBe(1);
      });
    });

    // #3269 round 1 fixes.
    it("a scrubbed row under the id that may be the same work isn't stored again under a new id (unknown or unrecorded sender)", async () => {
      await laptop.repo.create({ qitemId: "qitem-scr-1", ...PUSHED });
      await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-scr-1", action: "scrub" }] } });
      for (const relay of [null, "host-sender"] as const) {
        const res = await push("qitem-scr-1", {}, relay);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: "qitem_erased", localQitemId: "qitem-scr-1" });
      }
      expect(rows()).toBe(1);
    });

    it("a proven local create's retry finds its own row, not a relayed item under the same id that moved to a receipt", async () => {
      expect((await localCreate("qitem-sh-1", { "X-OpenRig-Session": "orch@rig-a" })).status).toBe(201);
      const relayed = await push("qitem-sh-1", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "other work" }, "host-laptop");
      const moved = ((await relayed.json()) as { qitemId: string }).qitemId;
      expect(moved).not.toBe("qitem-sh-1");
      const local = await localCreate("qitem-sh-1", { "X-OpenRig-Session": "orch@rig-a" });
      expect(local.headers.get("X-OpenRig-Queue-Created")).toBe("0");
      expect(await local.json()).toMatchObject({ qitemId: "qitem-sh-1" });
      const relayRetry = await push("qitem-sh-1", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "other work" }, "host-laptop");
      expect(await relayRetry.json()).toMatchObject({ qitemId: moved });
      expect(rows()).toBe(2);
    });

    it("a create marked origin-unknown never takes the local retry rule, even against a local row with no recorded sender", async () => {
      await laptop.repo.create({ qitemId: "qitem-ou-2", sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "local work", nudge: false });
      const res = await localCreate("qitem-ou-2", { "X-OpenRig-Session": "orch@rig-a", "X-OpenRig-Origin-Unknown": "true" });
      await arrivedBeside(res, "qitem-ou-2", "possible_duplicate");
      expect(rows()).toBe(2);
    });

    it("by sender, this host's two items under one id (a local create and a relayed one) are never taken for each other", async () => {
      expect((await localCreate("qitem-amb-1", { "X-OpenRig-Session": "orch@rig-a" })).status).toBe(201);
      const relayed = await push("qitem-amb-1", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "other work" }, "host-laptop");
      const moved = ((await relayed.json()) as { qitemId: string }).qitemId;
      const read = await as("host-laptop", () => laptop.app.request("/api/queue/by-sender/qitem-amb-1?sender=host-laptop", {}, LOCAL));
      expect(read.status).toBe(409);
      expect(await read.json()).toMatchObject({ error: "sender_item_ambiguous", localQitemIds: ["qitem-amb-1", moved] });
      const before = laptop.repo.getById("qitem-amb-1");
      const update = await as("host-laptop", () => laptop.app.request("/api/queue/qitem-amb-1/update?sender=host-laptop", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-b" },
        body: JSON.stringify({ actorSession: "dev@rig-b", state: "done", closureReason: "no-follow-on" }),
      }, LOCAL));
      expect(update.status).toBe(409);
      expect(await update.json()).toMatchObject({ error: "sender_item_ambiguous" });
      expect(laptop.repo.getById("qitem-amb-1")).toEqual(before);
    });

    // Maintainer review 7331158220, item 4: an unproven caller writes the row under the id, as main does, and is told of
    // the other items that arrived under it.
    it("an update from a caller whose sender reports no host id writes the row under the id and names the other items", async () => {
      expect((await push("qitem-su-1")).status).toBe(201);
      const moved = ((await (await push("qitem-su-1", {}, null)).json()) as { qitemId: string }).qitemId;
      const update = (id: string) => as("host-laptop", () => laptop.app.request(`/api/queue/${id}/update?senderUnknown=1`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-b" },
        body: JSON.stringify({ actorSession: "dev@rig-b", transitionNote: "seen" }),
      }, LOCAL));
      const written = await update("qitem-su-1");
      expect(written.status).toBe(200);
      const json = await written.json() as { qitemId: string; senderQitemId?: string; advisories?: Array<{ code: string; localQitemIds?: string[] }> };
      expect(json.qitemId).toBe("qitem-su-1");
      expect(json.senderQitemId).toBeUndefined();
      expect(json.advisories).toContainEqual(expect.objectContaining({ code: "other_items_under_id", localQitemIds: [moved] }));
      expect(laptop.repo.listTransitions("qitem-su-1").map((t) => t.transitionNote)).toContain("seen");
      // An id no item arrived under elsewhere names nothing else.
      const plain = await update(moved);
      expect(plain.status).toBe(200);
      expect(((await plain.json()) as { advisories?: unknown[] }).advisories ?? []).toEqual([]);
    });

    it("a create over a loopback tunnel whose session names another host is never this host's own create", async () => {
      expect((await localCreate("qitem-tun-1", { "X-OpenRig-Session": "orch@rig-a" })).status).toBe(201);
      const res = await localCreate("qitem-tun-1", { "X-OpenRig-Session": "orch@rig-a@host-other" });
      const moved = await arrivedBeside(res, "qitem-tun-1", "possible_duplicate");
      // Its sender is unknown here: no origin is recorded for it, never this host.
      expect(laptop.db.prepare("SELECT sender_host_id FROM queue_item_origins WHERE qitem_id = ?").get(moved)).toBeUndefined();
      expect(rows()).toBe(2);
    });

    // Maintainer review 7331158220, item 4: an item of unknown origin under the id refuses no write. The holder writes its
    // own row; any other caller writes the row under the id, as main does; each answer names the other item.
    it("a by-id write goes ahead while an item of unknown origin arrived under the id, naming it; the holder's included", async () => {
      expect((await push("qitem-wb-1")).status).toBe(201);
      // The same host's later create under the id, marked origin-unknown: moved, with no sender recorded.
      const moved = ((await (await push("qitem-wb-1", { body: "later work" }, null)).json()) as { qitemId: string }).qitemId;
      const update = (query: string) => as("host-laptop", () => laptop.app.request(`/api/queue/qitem-wb-1/update?${query}`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-b" },
        body: JSON.stringify({ actorSession: "dev@rig-b", state: "done", closureReason: "no-follow-on" }),
      }, LOCAL));
      const holder = await update("sender=host-sender");
      expect(holder.status).toBe(200);
      expect(await holder.json()).toMatchObject({ qitemId: "qitem-wb-1", state: "done",
        advisories: [expect.objectContaining({ code: "other_items_under_id", localQitemIds: [moved], message: expect.stringContaining("host-sender's own") })] });
      for (const query of ["sender=host-elsewhere", "senderUnknown=1"]) {
        const res = await as("host-laptop", () => laptop.app.request(`/api/queue/qitem-wb-1/update?${query}`, {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-b" },
          body: JSON.stringify({ actorSession: "dev@rig-b", transitionNote: `seen by ${query}` }),
        }, LOCAL));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ qitemId: "qitem-wb-1",
          advisories: [expect.objectContaining({ code: "other_items_under_id", localQitemIds: [moved] }),
            expect.objectContaining({ code: "note_without_wake", closedState: "done", closedBy: "dev@rig-b",
              message: expect.stringContaining("this update notified no one") })] });
      }
      // Each note is on the row under the id, and the other item is untouched.
      const notes = (id: string) => laptop.repo.listTransitions(id).map((t) => t.transitionNote);
      expect(notes("qitem-wb-1")).toEqual(expect.arrayContaining(["seen by sender=host-elsewhere", "seen by senderUnknown=1"]));
      expect(notes(moved)).not.toContain("seen by sender=host-elsewhere");
      expect(notes(moved)).not.toContain("seen by senderUnknown=1");
      expect(laptop.repo.getById(moved)?.state).toBe("pending");
    });

    it("a by-id write from a sender with no item under the id goes ahead when nothing arrived under it, as on main", async () => {
      expect((await push("qitem-wb-3")).status).toBe(201);
      for (const query of ["sender=host-elsewhere", "senderUnknown=1"]) {
        const update = await as("host-laptop", () => laptop.app.request(`/api/queue/qitem-wb-3/update?${query}`, {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-b" },
          body: JSON.stringify({ actorSession: "dev@rig-b", transitionNote: `seen by ${query}` }),
        }, LOCAL));
        expect(update.status).toBe(200);
      }
    });

    it("a by-id write from the item's own sender goes ahead when no other item arrived under the id", async () => {
      expect((await push("qitem-wb-2")).status).toBe(201);
      const update = await as("host-laptop", () => laptop.app.request("/api/queue/qitem-wb-2/update?sender=host-sender", {
        method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev@rig-b" },
        body: JSON.stringify({ actorSession: "dev@rig-b", transitionNote: "seen" }),
      }, LOCAL));
      expect(update.status).toBe(200);
    });

    it("show by sender names both of this host's items under one id, never one as the other's", async () => {
      expect((await localCreate("qitem-amb-2", { "X-OpenRig-Session": "orch@rig-a" })).status).toBe(201);
      const moved = ((await (await push("qitem-amb-2", { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "other work" }, "host-laptop")).json()) as { qitemId: string }).qitemId;
      const shown = await (await as("host-laptop", () => laptop.app.request("/api/queue/qitem-amb-2?sender=host-laptop", {}, LOCAL))).json() as Record<string, unknown>;
      expect(shown).toMatchObject({ qitemId: "qitem-amb-2", senderLocalQitemIds: ["qitem-amb-2", moved] });
      expect(shown.senderLocalQitemId).toBeUndefined();
      expect((shown.advisories as Array<{ code: string }>).map((a) => a.code)).toContain("sender_item_ambiguous");
    });

    it("a create marked origin-unknown is never this host's own caller, even from loopback: both arrive", async () => {
      expect((await push("qitem-ou-1")).status).toBe(201);
      const res = await localCreate("qitem-ou-1", { "X-OpenRig-Session": "orch@rig-a", "X-OpenRig-Origin-Unknown": "true" });
      await arrivedBeside(res, "qitem-ou-1", "possible_duplicate");
      expect(rows()).toBe(2);
    });

    // A row with no recorded sender may be this daemon's own (made through its own paths, or a local create from before
    // senders were recorded) or a legacy pushed row: nothing recorded tells them apart. Each path into such a row:
    describe("a row with no recorded sender (a local row or a legacy pushed row, which can't be told apart)", () => {
      const legacy = (qitemId: string) => laptop.repo.create({ qitemId, ...PUSHED });
      it("a known sender's push into it: both arrive, the push reported as a possible duplicate of it", async () => {
        await legacy("qitem-nosender-1");
        const before = laptop.repo.getById("qitem-nosender-1");
        const res = await push("qitem-nosender-1");
        const json = await (async () => { const id = await arrivedBeside(res.clone(), "qitem-nosender-1", "possible_duplicate"); return { id, body: await res.json() as { advisories: Array<{ code: string; message: string }> } }; })();
        expect(json.body.advisories.find((a) => a.code === "possible_duplicate")!.message).toContain("qitem-nosender-1");
        expect(laptop.repo.getById("qitem-nosender-1")).toEqual(before);
        expect(rows()).toBe(2);
      });
      // Only a proven local create is this host's own: a relay that names this host's id is still a relay.
      it.each([
        ["a push relayed under this host's own id", () => push("qitem-nosender-5", {}, "host-laptop")],
        ["a loopback create that carries a relay header with this host's id", () => as("host-laptop", () => laptop.app.request("/api/queue/create", {
          method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a@host-sender", "X-OpenRig-Relay": "host-laptop", "X-OpenRig-Provenance": "transport:v1" },
          body: JSON.stringify({ ...BASE, qitemId: "qitem-nosender-5" }),
        }, LOCAL))],
      ])("%s into it: both arrive, reported as a possible duplicate, the row unchanged", async (_label, run) => {
        await legacy("qitem-nosender-5");
        const before = laptop.repo.getById("qitem-nosender-5");
        await arrivedBeside(await run(), "qitem-nosender-5", "possible_duplicate");
        expect(laptop.repo.getById("qitem-nosender-5")).toEqual(before);
        expect(rows()).toBe(2);
      });

      it("a push with no relay (unknown sender) into it: both arrive, reported as a possible duplicate, never absorbed", async () => {
        await legacy("qitem-nosender-2");
        const before = laptop.repo.getById("qitem-nosender-2");
        const second = await arrivedBeside(await push("qitem-nosender-2", {}, null), "qitem-nosender-2", "possible_duplicate");
        expect(laptop.repo.getById("qitem-nosender-2")).toEqual(before);
        // An unknown sender's receipt has no sender: a later item with this id finds it as a possible duplicate.
        expect(laptop.db.prepare("SELECT local_qitem_id, sender_host_id FROM queue_pull_receipts WHERE remote_qitem_id = 'qitem-nosender-2'").all())
          .toEqual([{ local_qitem_id: second, sender_host_id: null }]);
        const third = await push("qitem-nosender-2", {}, null);
        const json = await third.json() as { qitemId: string; advisories: Array<{ code: string; message: string }> };
        expect(json.qitemId).not.toBe(second);
        expect(json.advisories.find((a) => a.code === "possible_duplicate")!.message).toContain(second);
        expect(rows()).toBe(3);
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

    // #4345: the same two orders name the other row as a possible match, for information only.
    it("pushed by the declared host, then pulled from a sender reporting another id: the pull's answer names the pushed row", async () => {
      expect((await push("qitem-decl-3")).status).toBe(201);
      for (const expected of ["accepted", "already-accepted"]) {
        const res = await acceptFrom("dell", "qitem-decl-3", { ...BASE, qitemId: "qitem-decl-3" }, "host-impostor");
        expect(res.status).toBe(200);
        const json = await res.json() as { outcome: string; localQitemId: string; possibleMatchOf?: string[]; possibleMatch?: { code: string; message: string } };
        expect(json.outcome).toBe(expected);
        expect(json.localQitemId).not.toBe("qitem-decl-3");
        expect(json.possibleMatchOf).toEqual(["qitem-decl-3"]);
        expect(json.possibleMatch).toMatchObject({ code: "possible_match", message: expect.stringMatching(/also here as qitem-decl-3.*declares hostId 'host-sender'.*Both rows stay/) });
      }
      // Nothing merged: both rows, and the pushed row is unchanged.
      expect(rows()).toBe(2);
      // An entry that declares no hostId, or a sender that reports the declared id, names nothing.
      expect(await outcome(await acceptFrom("other", "qitem-decl-3", { ...BASE, qitemId: "qitem-decl-3" }, "host-third"))).not.toHaveProperty("possibleMatchOf");
      expect(await outcome(await acceptFrom("dell", "qitem-decl-3", { ...PUSHED, qitemId: "qitem-decl-3" }, "host-sender"))).toEqual({ outcome: "already-accepted", localQitemId: "qitem-decl-3" });
    });

    it("pulled from a sender reporting another id, then pushed by the declared host: the push's answer names the pulled row", async () => {
      const pulled = await outcome(await acceptFrom("dell", "qitem-decl-4", { ...BASE, qitemId: "qitem-decl-4" }, "host-impostor"));
      expect(pulled.outcome).toBe("accepted");
      for (let n = 0; n < 2; n += 1) {
        const res = await push("qitem-decl-4");
        expect(res.status).toBe(201);
        const json = await res.json() as { qitemId: string; advisories?: Array<{ code: string; message: string }> };
        expect(json.qitemId).toBe("qitem-decl-4");
        expect(json.advisories).toEqual([{ code: "possible_match", message: expect.stringContaining(`also here as ${pulled.localQitemId}`) }]);
      }
      expect(rows()).toBe(2);
      // Another pusher, which no entry declares, gets no such line.
      expect(await advisoryCodes(await push("qitem-decl-5", {}, "host-elsewhere"))).toEqual([]);
      const other = await push("qitem-decl-4", {}, "host-elsewhere");
      expect(await advisoryCodes(other)).not.toContain("possible_match");
    });

    it("pulled from the declared host and from a sender reporting another id, then pushed by the declared host: the answer is its own pulled row and names the other", async () => {
      const own = await outcome(await acceptFrom("dell", "qitem-decl-6", { ...PUSHED, qitemId: "qitem-decl-6" }, "host-sender"));
      const other = await outcome(await acceptFrom("dell", "qitem-decl-6", { ...BASE, qitemId: "qitem-decl-6" }, "host-impostor"));
      expect([own.outcome, other.outcome]).toEqual(["accepted", "accepted"]);
      const before = laptop.repo.getById(own.localQitemId!);
      for (let n = 0; n < 2; n += 1) {
        const res = await push("qitem-decl-6");
        expect(res.status).toBe(201);
        expect(res.headers.get("X-OpenRig-Queue-Created")).toBe("0");
        const json = await res.json() as { qitemId: string; senderQitemId?: string; advisories?: Array<{ code: string; message: string }> };
        expect(json).toMatchObject({ qitemId: own.localQitemId, senderQitemId: "qitem-decl-6" });
        expect(json.advisories).toEqual([
          { code: "possible_match", message: expect.stringContaining(`also here as ${other.localQitemId}`) },
          { code: "qitem_id_reassigned", message: expect.stringContaining(own.localQitemId!) },
        ]);
        expect(json.advisories![0]!.message).not.toContain(own.localQitemId!);
      }
      // Nothing written: the same two rows, and the answered row unchanged.
      expect(rows()).toBe(2);
      expect(laptop.repo.getById(own.localQitemId!)).toEqual(before);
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

    it("a pushed row erased here: its marker keeps its sender, whose pull of the id is a conflict; another sender's arrives", async () => {
      expect((await push("qitem-e2")).status).toBe(201);
      expect(laptop.db.prepare("SELECT sender_host_id FROM queue_item_origins WHERE qitem_id = 'qitem-e2'").get()).toEqual({ sender_host_id: "host-sender" });
      const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-e2", action: "delete" }] } });
      expect(report.error).toBeUndefined();
      expect(laptop.db.prepare("SELECT 1 FROM queue_item_origins WHERE qitem_id = 'qitem-e2'").get()).toBeUndefined();
      expect(laptop.db.prepare("SELECT origin_host_id FROM queue_erased_ids WHERE qitem_id = 'qitem-e2'").get()).toEqual({ origin_host_id: "host-sender" });
      const same = await acceptFrom("dell", "qitem-e2", { ...BASE, qitemId: "qitem-e2" }, "host-sender");
      expect(same.status).toBe(409);
      expect(await outcome(same)).toMatchObject({ outcome: "conflict", message: expect.stringMatching(/from this sender was erased/) });
      expect(rows()).toBe(0);
      expect(receipts()).toBe(0);
      const other = await outcome(await acceptFrom("dell", "qitem-e2", { ...BASE, qitemId: "qitem-e2" }, "host-new"));
      expect(other.outcome).toBe("accepted");
      expect(other.localQitemId).not.toBe("qitem-e2");
      expect(rows()).toBe(1);
    });

    // A human update, the only create that takes a replyTo.
    const HUMAN_UPDATE = { destinationSession: "human-founder@external", humanIntent: "update", summary: "Status", evidenceRef: "/proof.md" };

    // #4345: a pushed reply whose parent, pushed by the same sender with its id kept, was erased here.
    it("a pushed row erased here: the same sender's pushed reply to it arrives without the link, named; another sender's is refused as before", async () => {
      expect((await push("qitem-e3")).status).toBe(201);
      const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-e3", action: "delete" }] } });
      expect(report.error).toBeUndefined();
      const reply = { ...HUMAN_UPDATE, replyTo: "qitem-e3" };
      for (const id of ["qitem-e3-reply", "qitem-e3-reply"]) {
        const res = await push(id, reply);
        expect(res.status).toBe(201);
        const json = await res.json() as { qitemId: string; replyTo?: string | null; tags: string[] };
        expect(json.qitemId).toBe("qitem-e3-reply");
        expect(json.replyTo ?? null).toBeNull();
        expect(json.tags).toContain("reply-to-unresolved:qitem-e3");
      }
      // The erased parent isn't brought back.
      expect(laptop.repo.getById("qitem-e3")).toBeNull();
      // The marker names another sender: that reply is refused as before, never linked.
      const other = await push("qitem-e3-other", reply, "host-elsewhere");
      expect(other.status).toBe(400);
      expect(await other.json()).toMatchObject({ error: "reply_to_not_found" });
    });

    it("a pushed row erased here: a reply from its sender that isn't a human update is refused as before (reply_to_requires_update)", async () => {
      const parentId = "qitem-qa-plain-parent";
      expect((await push(parentId)).status).toBe(201);
      const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: parentId, action: "delete" }] } });
      expect(report.error).toBeUndefined();
      const wrong = await push("qitem-qa-plain-reply", { replyTo: parentId });
      const raw = await wrong.json();
      expect(wrong.status, JSON.stringify(raw)).toBe(400);
      expect(raw).toMatchObject({ error: "reply_to_requires_update" });
    });

    // #4345: the same, once a pull adopted the pushed row (its receipt then names it).
    it("a pushed row adopted by a pull, then erased: a human update replying to it arrives unlinked; anything else is refused as before", async () => {
      expect((await push("qitem-e5")).status).toBe(201);
      expect(await outcome(await acceptFrom("dell", "qitem-e5", { ...PUSHED, qitemId: "qitem-e5" }, "host-sender"))).toEqual({ outcome: "already-accepted", localQitemId: "qitem-e5" });
      const report = await eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [{ qitemId: "qitem-e5", action: "delete" }] } });
      expect(report.error).toBeUndefined();
      const update = await push("qitem-e5-reply", { ...HUMAN_UPDATE, replyTo: "qitem-e5" });
      expect(update.status).toBe(201);
      expect((await update.json() as { tags: string[] }).tags).toContain("reply-to-unresolved:qitem-e5");
      const plain = await push("qitem-e5-plain", { replyTo: "qitem-e5" });
      expect(plain.status).toBe(400);
      expect(await plain.json()).toMatchObject({ error: "reply_to_requires_update" });
    });

    it("a database from before erased-id origins keeps a pushed reply's live link", async () => {
      const parentId = "qitem-qa-legacy-parent";
      await laptop.repo.create({ ...BASE, qitemId: parentId });
      laptop.db.exec("DROP TABLE queue_pull_receipts; DROP TABLE queue_item_origins; ALTER TABLE queue_erased_ids DROP COLUMN origin_host_id;");
      const response = await push("qitem-qa-legacy-reply", { ...HUMAN_UPDATE, replyTo: parentId });
      const raw = await response.json();
      expect(response.status, JSON.stringify(raw)).toBe(201);
      expect(raw).toMatchObject({ replyTo: parentId });
    });

    it("the same sender's pushed reply to its live pushed row keeps the link", async () => {
      expect((await push("qitem-e4")).status).toBe(201);
      const res = await push("qitem-e4-reply", { ...HUMAN_UPDATE, replyTo: "qitem-e4" });
      expect(res.status).toBe(201);
      const json = await res.json() as { replyTo?: string | null; tags: string[] };
      expect(json.replyTo).toBe("qitem-e4");
      expect(json.tags.some((tag) => tag.startsWith("reply-to-unresolved:"))).toBe(false);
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

  it("an id named both plainly and as a staged-pull record is planned once, in a dry run and an apply", async () => {
    staged("qitem-x7");
    const both = (apply: boolean) => eraseQueue(sender.db, { apply, nowIso: new Date().toISOString(), scope: { kind: "ids", entries: [
      { qitemId: "qitem-x7", action: "delete" }, { qitemId: "qitem-x7", action: "delete", record: "staged-pull" }] } });
    const once = [{ qitemId: "qitem-x7", action: "delete", state: "staged-pull", record: "staged-pull" }];
    const dry = await both(false);
    expect(dry.qitems).toEqual(once);
    expect(dry.alreadyAbsent).toEqual([]);
    expect(stagedCount("qitem-x7")).toBe(1);
    const applied = await both(true);
    expect(applied.error).toBeUndefined();
    expect(applied.qitems).toEqual(once);
    expect(applied.alreadyAbsent).toEqual([]);
    expect(stagedCount("qitem-x7")).toBe(0);
    expect(sender.db.prepare("SELECT 1 FROM queue_erased_ids WHERE qitem_id = 'qitem-x7'").get()).toBeTruthy();
    // A retry finds nothing left: the id is already absent, once.
    expect((await both(true)).alreadyAbsent).toEqual(["qitem-x7"]);
  });

  it("a row gone before its batch whose staged item this run removed is reported removed, not also already absent", async () => {
    staged("qitem-x8");
    // An internal create doesn't check staging, so the id is both a row and a staged item here.
    await sender.repo.create({ qitemId: "qitem-x8", sourceSession: "x@y", destinationSession: "dev@rig-b", body: "row words", nudge: false });
    const run = erase("qitem-x8", "delete");
    // Selection has run; the row goes before its batch.
    sender.db.prepare("DELETE FROM queue_items WHERE qitem_id = 'qitem-x8'").run();
    const report = await run;
    expect(report.error).toBeUndefined();
    expect(report.qitems).toEqual([{ qitemId: "qitem-x8", action: "delete", state: "staged-pull", record: "staged-pull" }]);
    expect(report.alreadyAbsent).toEqual([]);
    expect(stagedCount("qitem-x8")).toBe(0);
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

  it("scrubbing a shared id retires the stage without changing how the surviving row answers creates", async () => {
    const qitemId = "qitem-shared-scrub";
    const create = (destinationSession: string, sourceSession = "orch@rig-a") => as("host-sender", () => sender.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": sourceSession },
      body: JSON.stringify({ qitemId, sourceSession, destinationSession, body: "queue words", nudge: false }),
    }, LOCAL));
    expect((await create("dev@rig-b")).status).toBe(201);
    // A database from before the routes kept these ids separate can contain both records.
    sender.db.prepare(`INSERT INTO queue_pull_staged (qitem_id, receiver, source_session, destination_session, payload, digest, staged_at)
      VALUES (?, 'laptop', 'orch@rig-a@host-sender', 'dev@rig-b', '{"create":{"body":"staged words"}}', 'sha256:x', '2026-12-01T00:00:00Z')`).run(qitemId);

    const report = await as("host-sender", () => erase(qitemId, "scrub"));
    expect(report.error).toBeUndefined();
    expect(stagedCount(qitemId)).toBe(0);
    const marker = sender.db.prepare("SELECT origin_host_id, record_kind FROM queue_erased_ids WHERE qitem_id = ?");
    expect(marker.get(qitemId)).toEqual({ origin_host_id: "host-sender", record_kind: "staged-pull" });
    const surviving = sender.repo.getById(qitemId);
    expect(surviving).toMatchObject({ qitemId, body: "", contentErasedAt: expect.any(String) });

    const retry = await create("dev@rig-b");
    expect(retry.status).toBe(201);
    expect(retry.headers.get("X-OpenRig-Queue-Created")).toBe("0");
    expect(await retry.json()).toMatchObject({ qitemId, body: "", contentErasedAt: surviving?.contentErasedAt });
    for (const conflict of [await create("other@rig-b"), await create("dev@rig-b", "other@rig-a")]) {
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: "qitem_id_reuse" });
    }
    expect(sender.repo.getById(qitemId)).toEqual(surviving);
    await expect(as("host-sender", () => staged(qitemId))).rejects.toMatchObject({ code: "qitem_erased" });
  });

  it("refuses queue creates for an erased staged-only id and explains how to submit different work", async () => {
    const qitemId = "qitem-erased-stage-create";
    staged(qitemId);
    expect((await as("host-sender", () => erase(qitemId, "delete"))).error).toBeUndefined();
    const sourceSession = "orch@rig-a";
    const response = await as("host-sender", () => sender.app.request("/api/queue/create", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": sourceSession },
      body: JSON.stringify({ qitemId, sourceSession, destinationSession: "dev@rig-b", body: "different work", nudge: false }),
    }, LOCAL));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "qitem_erased",
      message: `Staged pull item ${qitemId} was erased on this host. Use a new ID for different work.` });
    expect(sender.repo.getById(qitemId)).toBeNull();
    expect(stagedCount(qitemId)).toBe(0);
  });

  it.each([
    { label: "a local create beside another sender's scrubbed row", holder: "host-other", origin: "host-sender", scrub: true, relay: null, unknown: false },
    { label: "a relay from the erased stage's sender", holder: "host-other", origin: "host-relay", scrub: false, relay: "host-relay", unknown: false },
    { label: "a relay with unknown origin", holder: "host-other", origin: "host-sender", scrub: false, relay: "host-relay", unknown: true },
    { label: "a relay naming this host beside its scrubbed row", holder: "host-sender", origin: "host-sender", scrub: true, relay: "host-sender", unknown: false },
  ])("an unrelated row does not let $label recreate an erased stage", async ({ holder, origin, scrub, relay, unknown }) => {
    const qitemId = "qitem-erased-stage-reuse";
    staged(qitemId);
    await sender.repo.create({ qitemId, sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "queue words", nudge: false });
    recordItemOrigin(sender.db, qitemId, holder, null);
    const report = await as("host-sender", () => scrub ? erase(qitemId, "scrub") : eraseQueue(sender.db, {
      apply: true, nowIso: "2026-12-07T00:00:00Z", scope: { kind: "ids", entries: [{ qitemId, action: "delete",
        record: "staged-pull", originHostId: origin, markerKind: "staged-pull", batch: "stage-erase" }],
      commits: [{ batch: "stage-erase", committed: true }] },
    }));
    expect(report.error).toBeUndefined();
    expect(stagedCount(qitemId)).toBe(0);
    const surviving = sender.repo.getById(qitemId);
    const sourceSession = relay === null ? "caller@rig-a" : `caller@rig-a@${relay}`;
    const headers: Record<string, string> = { "Content-Type": "application/json", "X-OpenRig-Session": sourceSession };
    if (relay !== null) {
      headers["X-OpenRig-Relay"] = relay;
      headers["X-OpenRig-Provenance"] = "transport:v1";
    }
    if (unknown) headers["X-OpenRig-Origin-Unknown"] = "true";
    const response = await as("host-sender", () => sender.app.request("/api/queue/create", {
      method: "POST", headers,
      body: JSON.stringify({ qitemId, sourceSession, destinationSession: "dev@rig-b", body: "erased work", nudge: false }),
    }, relay === null ? LOCAL : undefined));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "qitem_erased" });
    expect(sender.db.prepare("SELECT qitem_id FROM queue_items").pluck().all()).toEqual([qitemId]);
    expect(sender.repo.getById(qitemId)).toEqual(surviving);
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

  // Maintainer review 7338519382, item 2: a member named bare or with this host's id is one seat here; a member on
  // another host is another seat.
  it.each([
    ["a self-qualified member erases a stage stored bare", "orch@rig-a", "orch@rig-a@host-sender"],
    ["a bare member erases a stage stored self-qualified", "orch@rig-a@host-sender", "orch@rig-a"],
  ])("account deletion: %s", async (_label, storedSource, member) => {
    const stageFrom = (id: string, source: string) =>
      stagePull(sender.db, { qitemId: id, receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: id, sourceSession: source, body: "staged words" }) });
    stageFrom("qitem-sp-1", storedSource);
    stageFrom("qitem-sp-2", "orch@rig-a@host-other");
    const report = await as("host-sender", () => eraseQueue(sender.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "members", members: [member] } }));
    expect(report.error).toBeUndefined();
    expect(report.qitems.filter((q) => q.state === "staged-pull").map((q) => q.qitemId)).toEqual(["qitem-sp-1"]);
    expect(stagedCount("qitem-sp-1")).toBe(0);
    expect(stagedCount("qitem-sp-2")).toBe(1);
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

  it("replays a shared-ID scrub with only the staged item's origin in the marker", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shared-scrub-ledger-"));
    const qitemId = "qitem-shared-ledger";
    try {
      staged(qitemId);
      await sender.repo.create({ qitemId, sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "queue words", nudge: false });
      recordItemOrigin(sender.db, qitemId, "host-other", null);
      const restored = new Database(sender.db.serialize());
      try {
        const ledgerPath = join(dir, "ledger.jsonl");
        const nowIso = "2026-12-07T00:00:00Z";
        const marker = (db: Database.Database) =>
          db.prepare("SELECT origin_host_id, record_kind FROM queue_erased_ids WHERE qitem_id = ?").get(qitemId);
        const report = await as("host-sender", () => eraseQueue(sender.db, { apply: true, nowIso, ledgerPath,
          scope: { kind: "ids", entries: [{ qitemId, action: "scrub" }] } }));
        expect(report.error).toBeUndefined();
        expect(marker(sender.db)).toEqual({ origin_host_id: "host-sender", record_kind: "staged-pull" });
        type IdScope = Extract<EraseScope, { kind: "ids" }>;
        const lines = ledgerEntries(ledgerPath);
        const entries = lines.filter(line => typeof line.qitemId === "string") as IdScope["entries"];
        const commits = lines.filter(line => typeof line.committed === "boolean") as IdScope["commits"];
        const replayed = await eraseQueue(restored, { apply: true, nowIso, scope: { kind: "ids", entries, commits } });
        expect(replayed.error).toBeUndefined();
        expect(restored.prepare("SELECT body FROM queue_items WHERE qitem_id = ?").get(qitemId)).toEqual({ body: "" });
        expect(restored.prepare("SELECT 1 FROM queue_pull_staged WHERE qitem_id = ?").get(qitemId)).toBeUndefined();
        expect(marker(restored)).toEqual(marker(sender.db));
      } finally {
        restored.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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

// #3269, maintainer item 7 (2(a)): an erased-id marker keeps the host id of the daemon that sent the erased work.
describe("an erased-id marker's origin", () => {
  const origin = (db: Database.Database, id: string) =>
    (db.prepare("SELECT origin_host_id AS o FROM queue_erased_ids WHERE qitem_id = ?").get(id) as { o: string | null } | undefined)?.o;
  const eraseIds = (db: Database.Database, ids: string[], ledgerPath?: string) =>
    eraseQueue(db, { apply: true, nowIso: new Date().toISOString(), ...(ledgerPath ? { ledgerPath } : {}), scope: { kind: "ids", entries: ids.map((qitemId) => ({ qitemId, action: "delete" as const })) } });
  const row = (id: string) => laptop.repo.create({ qitemId: id, sourceSession: "x@y", destinationSession: "dev@rig-b", body: "b", nudge: false });

  it("is the row's recorded sender, this host for an erased staged item, and NULL when unknown or when two origins meet", async () => {
    await as("host-laptop", async () => {
      await row("qitem-o1");
      recordItemOrigin(laptop.db, "qitem-o1", "host-sender", null);
      await row("qitem-o2");
      // A row and a staged item under one id (an internal create doesn't check staging): two origins.
      stagePull(laptop.db, { qitemId: "qitem-o4", receiver: "desk", payload: payloadFor({ ...BASE, qitemId: "qitem-o4" }) });
      await row("qitem-o4");
      recordItemOrigin(laptop.db, "qitem-o4", "host-a", null);
      stagePull(laptop.db, { qitemId: "qitem-o5", receiver: "desk", payload: payloadFor({ ...BASE, qitemId: "qitem-o5" }) });
      expect((await eraseIds(laptop.db, ["qitem-o1", "qitem-o2", "qitem-o3", "qitem-o4", "qitem-o5"])).error).toBeUndefined();
    });
    expect(origin(laptop.db, "qitem-o1")).toBe("host-sender");
    expect(origin(laptop.db, "qitem-o2")).toBeNull();
    expect(origin(laptop.db, "qitem-o3")).toBeNull();
    expect(origin(laptop.db, "qitem-o4")).toBeNull();
    expect(origin(laptop.db, "qitem-o5")).toBe("host-laptop");
    // A retry finds the ids absent and leaves their markers as they are.
    await as("host-laptop", () => eraseIds(laptop.db, ["qitem-o1", "qitem-o5"]));
    expect(origin(laptop.db, "qitem-o1")).toBe("host-sender");
    expect(origin(laptop.db, "qitem-o5")).toBe("host-laptop");
  });

  it("a plain repeat erase of an absent id records the origin of the marker it kept, so its replay keeps it too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "origin-keep-"));
    try {
      const ledgerPath = join(dir, "ledger.jsonl");
      laptop.db.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, origin_host_id) VALUES ('qitem-k1', '2026-12-01T00:00:00Z', 'test', 'host-a')").run();
      const backup = laptop.db.serialize();
      await as("host-laptop", () => eraseIds(laptop.db, ["qitem-k1"], ledgerPath));
      expect(origin(laptop.db, "qitem-k1")).toBe("host-a");
      const lines = readFileSync(ledgerPath, "utf-8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.filter((l) => typeof l.qitemId === "string").map((l) => l.originHostId)).toEqual(["host-a"]);
      const restored = new Database(backup);
      try {
        const entries = lines.filter((l) => typeof l.qitemId === "string").map((l) => ({ qitemId: l.qitemId as string, action: "delete" as const,
          batch: l.batch as string, record: "queue-row" as const, originHostId: l.originHostId as string }));
        const commits = lines.filter((l) => l.qitemId === undefined).map((l) => ({ batch: l.batch as string, committed: l.committed as boolean }));
        await as("host-laptop", () => eraseQueue(restored, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries, commits } }));
        expect(origin(restored, "qitem-k1")).toBe("host-a");
      } finally {
        restored.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Maintainer review 7331158220, item 1: a selected row that another erasure deletes before its batch.
  describe("a row deleted by another erasure after selection, before its batch", () => {
    const pullFrom = (side: Side, remoteId: string, senderHostId: string) => {
      const payload = payloadFor({ ...BASE, sourceSession: `orch@rig-a@${senderHostId}`, qitemId: remoteId });
      return as("host-laptop", () => side.app.request("/api/queue/pull/accept", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entry: "dell", senderHostId, item: { qitemId: remoteId, digest: pullPayloadDigest(payload), payload } }),
      }, LOCAL));
    };
    // The run yields after each events window (an unrelated event makes one); with a window of 1, this lands after
    // selection and before the batches.
    const runWithGoneRow = async (id: string, keptMarker: { origin: string | null } | null, ledgerPath: string) => {
      laptop.db.prepare("INSERT INTO events (type, payload) VALUES ('test.unrelated', '{}')").run();
      const run = as("host-laptop", () => eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), ledgerPath, eventsWindow: 1,
        scope: { kind: "ids", entries: [{ qitemId: id, action: "delete" as const }] } }));
      await new Promise((resolve) => setImmediate(resolve));
      laptop.db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ?").run(id);
      laptop.db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(id);
      laptop.db.prepare("DELETE FROM queue_item_origins WHERE qitem_id = ?").run(id);
      if (keptMarker) laptop.db.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, origin_host_id) VALUES (?, '2026-12-01T00:00:00Z', 'other erasure', ?)").run(id, keptMarker.origin);
      return run;
    };
    const ledgerLines = (ledgerPath: string) => readFileSync(ledgerPath, "utf-8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const replay = async (db: Database.Database, lines: Array<Record<string, unknown>>) => {
      const entries = lines.filter((l) => typeof l.qitemId === "string").map((l) => ({ qitemId: l.qitemId as string, action: "delete" as const,
        batch: l.batch as string, record: "queue-row" as const, ...("originHostId" in l ? { originHostId: l.originHostId as string | null } : {}) }));
      const commits = lines.filter((l) => l.qitemId === undefined).map((l) => ({ batch: l.batch as string, committed: l.committed as boolean }));
      return as("host-laptop", () => eraseQueue(db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries, commits } }));
    };

    it("its ledger line records the origin of the marker kept, so after a replay another known sender's pull still arrives", async () => {
      const dir = mkdtempSync(join(tmpdir(), "origin-gone-"));
      try {
        const ledgerPath = join(dir, "ledger.jsonl");
        await row("qitem-g1");
        recordItemOrigin(laptop.db, "qitem-g1", "host-a", null);
        const backup = laptop.db.serialize();
        const report = await runWithGoneRow("qitem-g1", { origin: "host-a" }, ledgerPath);
        expect(report.error).toBeUndefined();
        expect(report.alreadyAbsent).toEqual(["qitem-g1"]);
        expect(origin(laptop.db, "qitem-g1")).toBe("host-a");
        const lines = ledgerLines(ledgerPath);
        expect(lines.filter((l) => l.qitemId === "qitem-g1").map((l) => l.originHostId)).toEqual([origin(laptop.db, "qitem-g1")]);
        const restored = makeSide(LAPTOP_REGISTRY, {}, new Database(backup));
        try {
          expect((await replay(restored.db, lines)).error).toBeUndefined();
          expect(origin(restored.db, "qitem-g1")).toBe("host-a");
          // Sender B's item with this id is its own work and arrives; sender A's is held.
          const other = await pullFrom(restored, "qitem-g1", "host-b");
          expect(other.status).toBeLessThan(300);
          expect((await pullFrom(restored, "qitem-g1", "host-a")).status).toBe(409);
        } finally {
          restored.db.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("with no marker kept, the line records the origin of the marker it writes; a kept marker with no origin stays NULL", async () => {
      const dir = mkdtempSync(join(tmpdir(), "origin-gone-"));
      try {
        await row("qitem-g2");
        recordItemOrigin(laptop.db, "qitem-g2", "host-a", null);
        const none = join(dir, "none.jsonl");
        await runWithGoneRow("qitem-g2", null, none);
        // The row's origin went with it, so the marker written for the id has none, and so does its line.
        expect(origin(laptop.db, "qitem-g2")).toBeNull();
        expect(ledgerLines(none).filter((l) => l.qitemId === "qitem-g2").map((l) => l.originHostId)).toEqual([null]);
        await row("qitem-g3");
        recordItemOrigin(laptop.db, "qitem-g3", "host-a", null);
        const unknown = join(dir, "unknown.jsonl");
        await runWithGoneRow("qitem-g3", { origin: null }, unknown);
        expect(origin(laptop.db, "qitem-g3")).toBeNull();
        expect(ledgerLines(unknown).filter((l) => l.qitemId === "qitem-g3").map((l) => l.originHostId)).toEqual([null]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("goes in the ledger line, so a replay after a restore writes the same marker; a line from before origins reads as NULL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "origin-ledger-"));
    try {
      const ledgerPath = join(dir, "ledger.jsonl");
      await row("qitem-r1");
      recordItemOrigin(laptop.db, "qitem-r1", "host-sender", null);
      await row("qitem-r2");
      recordItemOrigin(laptop.db, "qitem-r2", "host-sender", null);
      const backup = laptop.db.serialize();
      await as("host-laptop", () => eraseIds(laptop.db, ["qitem-r1", "qitem-r2"], ledgerPath));
      const lines = readFileSync(ledgerPath, "utf-8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.filter((l) => typeof l.qitemId === "string").map((l) => [l.qitemId, l.originHostId])).toEqual([["qitem-r1", "host-sender"], ["qitem-r2", "host-sender"]]);
      const restored = new Database(backup);
      try {
        // qitem-r2's line is as an older build wrote it, without an origin.
        const entries = lines.filter((l) => typeof l.qitemId === "string").map((l) => ({ qitemId: l.qitemId as string, action: "delete" as const,
          batch: l.batch as string, record: "queue-row" as const, ...(l.qitemId === "qitem-r1" ? { originHostId: l.originHostId as string } : {}) }));
        const commits = lines.filter((l) => l.qitemId === undefined).map((l) => ({ batch: l.batch as string, committed: l.committed as boolean }));
        const report = await as("host-laptop", () => eraseQueue(restored, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids", entries, commits } }));
        expect(report.error).toBeUndefined();
        expect(origin(restored, "qitem-r1")).toBe("host-sender");
        expect(origin(restored, "qitem-r2")).toBeNull();
      } finally {
        restored.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the erase route takes a ledger line's origin and refuses one that isn't a host id or null", async () => {
    const erase = (ids: unknown[]) => as("host-laptop", () => laptop.app.request("/api/queue/erase", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "ops@rig-b" },
      body: JSON.stringify({ apply: true, ids }),
    }, LOCAL));
    const bad = await erase([{ qitemId: "qitem-l1", action: "delete", batch: "b1", originHostId: 7 }, { batch: "b1", committed: true }]);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "erase_entry_invalid" });
    const ok = await erase([{ qitemId: "qitem-l1", action: "delete", batch: "b1", originHostId: "host-a" }, { batch: "b1", committed: true }]);
    expect(ok.status).toBeLessThan(300);
    expect(origin(laptop.db, "qitem-l1")).toBe("host-a");
  });

  describe("a pull of an erased id", () => {
    const pull = (remoteId: string, senderHostId: string | null) => {
      const payload = payloadFor({ ...BASE, qitemId: remoteId });
      return as("host-laptop", () => laptop.app.request("/api/queue/pull/accept", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entry: "dell", senderHostId, item: { qitemId: remoteId, digest: pullPayloadDigest(payload), payload } }),
      }, LOCAL));
    };
    const mark = (id: string, originHostId: string | null) =>
      laptop.db.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, origin_host_id) VALUES (?, '2026-12-01T00:00:00Z', 'test', ?)").run(id, originHostId);

    it("with no origin is held for every sender and reported as an erased id of unknown origin", async () => {
      mark("qitem-p1", null);
      for (const senderHostId of ["host-sender", "host-new", null]) {
        const res = await pull("qitem-p1", senderHostId);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ outcome: "conflict", message: expect.stringContaining("erased id, unknown origin") });
      }
      expect(laptop.db.prepare("SELECT COUNT(*) c FROM queue_items").get()).toEqual({ c: 0 });
    });

    it("with a known origin is held for that sender and for an unknown one; another sender's item arrives", async () => {
      mark("qitem-p2", "host-a");
      expect((await pull("qitem-p2", "host-a")).status).toBe(409);
      const unknown = await pull("qitem-p2", null);
      expect(unknown.status).toBe(409);
      expect(await unknown.json()).toMatchObject({ message: expect.stringContaining("(erased work from host-a); this item's sender is unknown") });
      const other = await pull("qitem-p2", "host-b");
      expect(other.status).toBe(200);
      expect(await other.json()).toMatchObject({ outcome: "accepted" });
    });
  });

  it("on a sender, staging is refused only for a marker with this host's origin or none", async () => {
    await as("host-sender", async () => {
      const mark = (id: string, originHostId: string | null) =>
        sender.db.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, origin_host_id) VALUES (?, '2026-12-01T00:00:00Z', 'test', ?)").run(id, originHostId);
      const stageOne = (id: string) => stagePull(sender.db, { qitemId: id, receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: id }) });
      mark("qitem-st-1", "host-other");
      mark("qitem-st-2", "host-sender");
      mark("qitem-st-3", null);
      expect(stageOne("qitem-st-1").item.qitemId).toBe("qitem-st-1");
      expect(() => stageOne("qitem-st-2")).toThrow(/erased/);
      expect(() => stageOne("qitem-st-3")).toThrow(/erased/);
    });
  });

  it("a replayed ledger line merges its origin into a marker already there, with nothing behind the id; an old line widens it to NULL", async () => {
    const replayOne = (id: string, origin: string | null | undefined) => eraseQueue(laptop.db, { apply: true, nowIso: new Date().toISOString(), scope: { kind: "ids",
      entries: [{ qitemId: id, action: "delete", batch: `b-${id}`, record: "queue-row", ...(origin !== undefined ? { originHostId: origin } : {}) }],
      commits: [{ batch: `b-${id}`, committed: true }] } });
    const mark = (id: string, originHostId: string) =>
      laptop.db.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, origin_host_id) VALUES (?, '2026-12-01T00:00:00Z', 'test', ?)").run(id, originHostId);
    mark("qitem-rp-1", "host-a");
    mark("qitem-rp-2", "host-a");
    mark("qitem-rp-3", "host-a");
    await as("host-laptop", async () => {
      await replayOne("qitem-rp-1", "host-b");
      await replayOne("qitem-rp-2", "host-a");
      await replayOne("qitem-rp-3", undefined);
    });
    expect(origin(laptop.db, "qitem-rp-1")).toBeNull();
    expect(origin(laptop.db, "qitem-rp-2")).toBe("host-a");
    expect(origin(laptop.db, "qitem-rp-3")).toBeNull();
  });

  it("on a sender, hides a waiting staged item only for a marker with this host's origin or none", async () => {
    await as("host-sender", async () => {
      const mark = (id: string, originHostId: string | null) =>
        sender.db.prepare("INSERT INTO queue_erased_ids (qitem_id, erased_at, reason, origin_host_id) VALUES (?, '2026-12-01T00:00:00Z', 'test', ?)").run(id, originHostId);
      const items = ["qitem-h1", "qitem-h2", "qitem-h3"].map((id) => stagePull(sender.db, { qitemId: id, receiver: "laptop", payload: payloadFor({ ...BASE, qitemId: id }) }).item);
      mark("qitem-h1", "host-other");
      mark("qitem-h2", "host-sender");
      mark("qitem-h3", null);
      expect(listStagedPulls(sender.db, { receiver: "laptop" }).items.map((i) => i.qitemId)).toEqual(["qitem-h1"]);
      expect(stagedPullGroups(sender.db).map((g) => g.count)).toEqual([1]);
      expect(ackStagedPulls(sender.db, "laptop", items.map((i) => ({ qitemId: i.qitemId, digest: i.digest }))).map((r) => r.outcome))
        .toEqual(["accepted", "not-staged-for-receiver", "not-staged-for-receiver"]);
    });
  });
});
