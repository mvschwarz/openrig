// #3269 — queue delivery pulled over SSH: the daemon routes.
// Sender: POST /create for a host that receives by pull stages the forward body (202, awaiting-pull), writes no queue row
// and calls no one; GET /pull/staged lists it; POST /pull/v2/ack clears it. Receiver: POST /pull/accept takes an item from an
// ssh entry with queue_pull and makes one local row, re-hosted to that entry. The pull routes take a local client only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { queueRoutes, CROSS_HOST_TAG } from "../src/routes/queue.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { pullPayloadDigest, QUEUE_PULL_PROTOCOL, type StagedPullPayload } from "../src/domain/queue-pull.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

const SENDER_REGISTRY: HostRegistry = {
  hosts: [
    { id: "anon-b", transport: "http", url: "http://anon-b:7433" },
    { id: "relay-b", hostId: "host-relay", transport: "http", url: "http://relay-b:7433", queue_delivery: "pull" },
  ],
  pullReceivers: [{ id: "laptop", hostId: "host-laptop", queue_delivery: "pull" }],
};

const LAPTOP_REGISTRY: HostRegistry = {
  hosts: [
    { id: "dell", hostId: "host-sender", transport: "ssh", target: "dell.local", queue_pull: true },
    { id: "plain", transport: "ssh", target: "plain.local" },
    // A paired machine's home: pulled over http with the home's operator token.
    { id: "home", hostId: "host-home", transport: "http", url: "http://home.example:7433", bearer_env: "HOME_TOKEN", queue_pull: true },
    { id: "pushes", transport: "http", url: "http://pushes.example:7433" },
  ],
};

interface Side { db: Database.Database; repo: QueueRepository; app: Hono; fetchSpy: ReturnType<typeof vi.fn> }

function makeSide(registry: HostRegistry, operatorToken?: string | null): Side {
  const db = cloneAllMigrationsTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ qitemId: "qitem-remote", state: "pending" }), {
    status: 201, headers: { "Content-Type": "application/json" },
  }));
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("eventBus", bus);
    set("queueRepo", repo);
    set("hostRegistryLoader", () => ({ ok: true, registry }));
    set("remoteFetchImpl", fetchSpy);
    await next();
  });
  app.route("/api/queue", queueRoutes(operatorToken === undefined ? undefined : { operatorToken }));
  return { db, repo, app, fetchSpy };
}

function create(side: Side, body: Record<string, unknown>) {
  return side.app.request("/api/queue/create", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": String(body["sourceSession"]) },
    body: JSON.stringify(body),
  });
}

function pullPost(side: Side, path: string, body: unknown, headers: Record<string, string> = {}, env: object | undefined = LOCAL) {
  return side.app.request(`/api/queue/pull/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
  }, env);
}

function staged(side: Side, query: string, headers: Record<string, string> = {}, env: object | undefined = LOCAL) {
  return side.app.request(`/api/queue/pull/staged${query}`, { headers }, env);
}

const count = (db: Database.Database, sql: string) => (db.prepare(sql).get() as { c: number }).c;
const queueRows = (db: Database.Database) => count(db, "SELECT COUNT(*) c FROM queue_items");
const stagedRows = (db: Database.Database) => count(db, "SELECT COUNT(*) c FROM queue_pull_staged");

const BASE = { sourceSession: "orch@rig-a", destinationSession: "dev@rig-b", body: "do the thing" };

/** Run `fn` as the named host: the self id is process-wide, so each side's calls run under its own. */
async function as<T>(hostId: string, fn: () => T | Promise<T>): Promise<T> {
  setSelfHostId(hostId);
  try { return await fn(); } finally { setSelfHostId(null); }
}

interface ListedItem { qitemId: string; digest: string; state: string; receiver: string; payload?: StagedPullPayload }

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

describe("POST /create for a host that receives by pull (sender)", () => {
  it.each([
    ["an address-less pull receiver, by entry id", "laptop", "laptop"],
    ["an address-less pull receiver, by hostId", "host-laptop", "laptop"],
    ["an http entry with queue_delivery: pull", "relay-b", "relay-b"],
  ])("%s: 202 awaiting-pull, staged forward body, no queue row and no HTTP forward", async (_label, hostId, receiver) => {
    const res = await as("host-sender", () => create(sender, { ...BASE, hostId, tags: ["t1"] }));
    expect(res.status).toBe(202);
    const json = await res.json() as Record<string, unknown>;
    expect(json).toMatchObject({ staged: true, delivery: "pull", receiver, state: "awaiting-pull" });
    expect(typeof json["qitemId"]).toBe("string");
    expect(json).not.toHaveProperty("payload");
    expect(sender.fetchSpy).not.toHaveBeenCalled();
    expect(queueRows(sender.db)).toBe(0);
    expect(stagedRows(sender.db)).toBe(1);

    const row = sender.db.prepare("SELECT payload FROM queue_pull_staged WHERE qitem_id = ?").get(json["qitemId"]) as { payload: string };
    const payload = JSON.parse(row.payload) as StagedPullPayload;
    expect(payload.carriedProvenance).toBe("transport:v1");
    expect(payload.create).toMatchObject({ qitemId: json["qitemId"], sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing" });
    expect(payload.create).not.toHaveProperty("hostId");
    expect(payload.create["tags"]).toEqual(expect.arrayContaining(["t1", CROSS_HOST_TAG]));
  });

  it("an ordinary http entry still forwards over HTTP and stages nothing (regression)", async () => {
    const res = await as("host-sender", () => create(sender, { ...BASE, hostId: "anon-b" }));
    expect(res.status).toBe(201);
    expect(sender.fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(sender.fetchSpy.mock.calls[0]![0])).toContain("anon-b:7433/api/queue/create");
    expect(stagedRows(sender.db)).toBe(0);
  });

  it("a same-id retry returns the stored stage; a changed body is reported as not saved", async () => {
    const first = await as("host-sender", () => create(sender, { ...BASE, hostId: "laptop", qitemId: "qitem-fixed" }));
    expect(first.status).toBe(202);
    const again = await as("host-sender", () => create(sender, { ...BASE, hostId: "laptop", qitemId: "qitem-fixed" }));
    expect(again.status).toBe(202);
    expect(await again.json()).not.toHaveProperty("createWarning");
    const changed = await as("host-sender", () => create(sender, { ...BASE, body: "changed", hostId: "laptop", qitemId: "qitem-fixed" }));
    expect(changed.status).toBe(202);
    expect(await changed.json()).toMatchObject({ qitemId: "qitem-fixed", createWarning: { code: "qitem_body_not_saved" } });
    expect(stagedRows(sender.db)).toBe(1);
    expect(sender.fetchSpy).not.toHaveBeenCalled();
  });
});

describe("pull routes take a local client only", () => {
  it.each([
    ["GET /pull/staged", (s: Side, h: Record<string, string>, env?: object) => staged(s, "?for=laptop", h, env)],
    ["POST /pull/v2/ack", (s: Side, h: Record<string, string>, env?: object) => pullPost(s, "v2/ack", { for: "laptop", acks: [], expectedSenderHostId: "host-sender" }, h, env)],
    ["POST /pull/accept", (s: Side, h: Record<string, string>, env?: object) => pullPost(s, "accept", { entry: "dell", item: {} }, h, env)],
  ])("%s: 403 with X-OpenRig-Relay from loopback, and 403 without a loopback peer", async (_label, call) => {
    const relayed = await call(sender, { "X-OpenRig-Relay": "host-other" }, LOCAL);
    expect(relayed.status).toBe(403);
    expect(await relayed.json()).toMatchObject({ error: "pull_local_client_required" });
    const remote = await call(sender, {}, { incoming: { socket: { remoteAddress: "203.0.113.9" } } });
    expect(remote.status).toBe(403);
    expect(queueRows(sender.db)).toBe(0);
  });
});

describe("a paired machine lists and acknowledges its rows with this daemon's operator token", () => {
  const TOKEN = "operator-fixture-token";
  const REMOTE = { incoming: { socket: { remoteAddress: "203.0.113.9" } } };
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  it("with the operator token, a remote peer lists the receiver's rows and acknowledges them; nothing else is opened", async () => {
    const paired = makeSide(SENDER_REGISTRY, TOKEN);
    try {
      const mine = await (await as("host-sender", () => create(paired, { ...BASE, hostId: "laptop" }))).json() as { qitemId: string };
      const listing = await as("host-sender", () => staged(paired, "?for=laptop", bearer(TOKEN), REMOTE));
      expect(listing.status).toBe(200);
      const listed = (await listing.json() as { items: ListedItem[] }).items;
      expect(listed.map((item) => item.qitemId)).toEqual([mine.qitemId]);
      const ack = await as("host-sender", () => pullPost(paired, "v2/ack", { for: "laptop", expectedSenderHostId: "host-sender",
        acks: [{ qitemId: mine.qitemId, digest: listed[0]!.digest, localQitemId: "qitem-on-laptop" }] }, bearer(TOKEN), REMOTE));
      expect(ack.status).toBe(200);
      expect(count(paired.db, "SELECT COUNT(*) c FROM queue_pull_staged WHERE accepted_at IS NULL")).toBe(0);
      // Accepting into this daemon and pushing its staged rows stay with a client on this machine.
      expect((await pullPost(paired, "accept", { entry: "dell", item: {} }, bearer(TOKEN), REMOTE)).status).toBe(403);
      expect((await pullPost(paired, "staged/push", { for: "laptop" }, bearer(TOKEN), REMOTE)).status).toBe(403);
    } finally {
      paired.db.close();
    }
  });

  it("a wrong token, no token, or a daemon with no operator token configured keeps the routes local-only", async () => {
    const paired = makeSide(SENDER_REGISTRY, TOKEN);
    try {
      for (const headers of [bearer("not-the-token"), {}]) {
        const res = await as("host-sender", () => staged(paired, "?for=laptop", headers, REMOTE));
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: "pull_local_client_required" });
      }
    } finally {
      paired.db.close();
    }
    const unconfigured = await as("host-sender", () => staged(sender, "?for=laptop", bearer(TOKEN), REMOTE));
    expect(unconfigured.status).toBe(403);
  });
});

describe("GET /pull/staged and POST /pull/v2/ack (sender)", () => {
  it("the acknowledgement without the sender check (POST /pull/ack) doesn't exist: 404, nothing cleared", async () => {
    const mine = await (await as("host-sender", () => create(sender, { ...BASE, hostId: "laptop" }))).json() as { qitemId: string };
    const listed = (await (await as("host-sender", () => staged(sender, "?for=laptop"))).json() as { items: ListedItem[] }).items[0]!;
    const res = await as("host-sender", () => pullPost(sender, "ack", { for: "laptop", acks: [{ qitemId: mine.qitemId, digest: listed.digest }] }));
    expect(res.status).toBe(404);
    expect((await (await as("host-sender", () => staged(sender, "?for=laptop"))).json() as { items: ListedItem[] }).items.map((i) => i.qitemId)).toEqual([mine.qitemId]);
  });

  it("lists the receiver's rows with payload by entry id or hostId; an unknown receiver is 404", async () => {
    const created = await (await as("host-sender", () => create(sender, { ...BASE, hostId: "laptop" }))).json() as { qitemId: string };
    await as("host-sender", () => create(sender, { ...BASE, hostId: "relay-b" }));

    for (const token of ["laptop", "host-laptop"]) {
      const res = await as("host-sender", () => staged(sender, `?for=${token}`));
      expect(res.status).toBe(200);
      const json = await res.json() as { protocol: string; senderHostId: string; receiver: string; items: ListedItem[] };
      expect(json).toMatchObject({ protocol: QUEUE_PULL_PROTOCOL, senderHostId: "host-sender", receiver: "laptop" });
      expect(json.items.map((i) => i.qitemId)).toEqual([created.qitemId]);
      expect(json.items[0]!.payload?.create).toMatchObject({ qitemId: created.qitemId, body: "do the thing" });
      expect(json.items[0]!.digest).toBe(pullPayloadDigest(json.items[0]!.payload!));
    }

    const unknown = await staged(sender, "?for=anon-b");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "pull_receiver_unknown" });
  });

  it("acks clear only the receiver's rows with the listed digest; a repeat is already-accepted", async () => {
    const mine = await (await as("host-sender", () => create(sender, { ...BASE, hostId: "laptop" }))).json() as { qitemId: string };
    const other = await (await as("host-sender", () => create(sender, { ...BASE, hostId: "relay-b" }))).json() as { qitemId: string };
    const listed = (await (await staged(sender, "?for=laptop")).json() as { items: ListedItem[] }).items[0]!;
    const otherDigest = (sender.db.prepare("SELECT digest FROM queue_pull_staged WHERE qitem_id = ?").get(other.qitemId) as { digest: string }).digest;

    const res = await as("host-sender", () => pullPost(sender, "v2/ack", { for: "host-laptop", expectedSenderHostId: "host-sender", acks: [
      { qitemId: mine.qitemId, digest: "sha256:wrong" },
      { qitemId: other.qitemId, digest: otherDigest },
    ] }));
    expect(res.status).toBe(200);
    expect((await res.json() as { results: unknown[] }).results).toEqual([
      { qitemId: mine.qitemId, outcome: "digest-mismatch" },
      { qitemId: other.qitemId, outcome: "not-staged-for-receiver" },
    ]);

    const ok = await as("host-sender", () => pullPost(sender, "v2/ack", { for: "laptop", expectedSenderHostId: "host-sender", acks: [{ qitemId: mine.qitemId, digest: listed.digest, localQitemId: "qitem-l1" }] }));
    expect((await ok.json() as { results: unknown[] }).results).toEqual([{ qitemId: mine.qitemId, outcome: "accepted" }]);
    const repeat = await as("host-sender", () => pullPost(sender, "v2/ack", { for: "laptop", expectedSenderHostId: "host-sender", acks: [{ qitemId: mine.qitemId, digest: listed.digest }] }));
    expect((await repeat.json() as { results: unknown[] }).results).toEqual([{ qitemId: mine.qitemId, outcome: "already-accepted" }]);

    expect((await (await staged(sender, "?for=laptop")).json() as { items: unknown[] }).items).toEqual([]);
    expect((await (await staged(sender, "?for=relay-b")).json() as { items: ListedItem[] }).items.map((i) => i.qitemId)).toEqual([other.qitemId]);
  });

  it("ack refuses an unknown receiver (404), a malformed ack list (400) and a missing or null listing sender id (400)", async () => {
    expect((await as("host-sender", () => pullPost(sender, "v2/ack", { for: "nobody", acks: [], expectedSenderHostId: "host-sender" }))).status).toBe(404);
    expect((await as("host-sender", () => pullPost(sender, "v2/ack", { for: "laptop", acks: [{ qitemId: "q" }], expectedSenderHostId: "host-sender" }))).status).toBe(400);
    for (const expected of [undefined, null, ""]) {
      expect((await as("host-sender", () => pullPost(sender, "v2/ack", { for: "laptop", acks: [], expectedSenderHostId: expected }))).status).toBe(400);
    }
  });

  it("an ack for a listing from another sender id clears nothing (409 pull_sender_changed)", async () => {
    const mine = await (await as("host-sender", () => create(sender, { ...BASE, hostId: "laptop" }))).json() as { qitemId: string };
    const listed = (await (await as("host-sender", () => staged(sender, "?for=laptop"))).json() as { items: ListedItem[] }).items[0]!;
    const res = await as("host-sender", () => pullPost(sender, "v2/ack", { for: "laptop", expectedSenderHostId: "host-other", acks: [{ qitemId: mine.qitemId, digest: listed.digest }] }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "pull_sender_changed" });
    // A daemon that reports no id clears nothing either, whatever id is named.
    const noId = await pullPost(sender, "v2/ack", { for: "laptop", expectedSenderHostId: "host-sender", acks: [{ qitemId: mine.qitemId, digest: listed.digest }] });
    expect(noId.status).toBe(409);
    expect((await (await as("host-sender", () => staged(sender, "?for=laptop"))).json() as { items: ListedItem[] }).items.map((i) => i.qitemId)).toEqual([mine.qitemId]);
  });
});

describe("POST /pull/accept (receiver)", () => {
  const remotePayload = (over: Record<string, unknown> = {}, carriedProvenance: string | null = "transport:v1"): StagedPullPayload => ({
    create: { qitemId: "qitem-remote-1", sourceSession: "orch@rig-a@host-sender", destinationSession: "dev@rig-b", body: "do the thing",
      tags: ["t1", CROSS_HOST_TAG], nudge: false, ...over },
    carriedProvenance,
  });
  const accept = (payload: StagedPullPayload, over: Record<string, unknown> = {}, item: Record<string, unknown> = {}) =>
    as("host-laptop", () => pullPost(laptop, "accept", {
      entry: "dell", senderHostId: "host-sender",
      item: { qitemId: "qitem-remote-1", digest: pullPayloadDigest(payload), payload, ...item },
      ...over,
    }));
  const createdProvenance = (qitemId: string) => (laptop.db.prepare(
    "SELECT identity_provenance p FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'created'",
  ).get(qitemId) as { p: string | null }).p;

  it("an http entry with queue_pull is accepted from: the source is re-hosted to that entry", async () => {
    const res = await accept(remotePayload({ sourceSession: "orch@rig-a@host-home" }), { entry: "home", senderHostId: "host-home" });
    expect(res.status).toBe(200);
    const json = await res.json() as { outcome: string; localQitemId: string };
    expect(json.outcome).toBe("accepted");
    expect(laptop.repo.getById(json.localQitemId)).toMatchObject({ sourceSession: "orch@rig-a@home", destinationSession: "dev@rig-b" });
  });

  it("an entry that is not an ssh or http entry with queue_pull is refused (400) and nothing is written", async () => {
    for (const entry of ["plain", "pushes", "nobody"]) {
      const res = await accept(remotePayload(), { entry });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "pull_entry_not_opted_in" });
    }
    expect(queueRows(laptop.db)).toBe(0);
  });

  it("a payload that does not match its digest is refused (400) and nothing is written", async () => {
    const res = await accept(remotePayload(), {}, { digest: pullPayloadDigest(remotePayload({ body: "other" })) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "pull_digest_mismatch" });
    expect(queueRows(laptop.db)).toBe(0);
    expect(count(laptop.db, "SELECT COUNT(*) c FROM queue_pull_receipts")).toBe(0);
  });

  it("accepts one row: source re-hosted to the entry, destination unchanged, pull tags, relay:v1 provenance", async () => {
    const res = await accept(remotePayload());
    expect(res.status).toBe(200);
    const json = await res.json() as { outcome: string; localQitemId: string; configFinding?: unknown };
    expect(json.outcome).toBe("accepted");
    expect(json).not.toHaveProperty("configFinding");
    const row = laptop.repo.getById(json.localQitemId)!;
    expect(row).toMatchObject({ sourceSession: "orch@rig-a@dell", destinationSession: "dev@rig-b", body: "do the thing" });
    expect(row.tags).toEqual(expect.arrayContaining(["t1", "pulled-from:dell", "pull-remote-id:qitem-remote-1", "pull-sender-host:host-sender"]));
    expect(row.tags).not.toContain("pull-sender-mismatch");
    expect(createdProvenance(json.localQitemId)).toBe("relay:v1");
    expect(queueRows(laptop.db)).toBe(1);
  });

  it.each([
    ["claimed:v1", "claimed:v1"],
    [null, "claimed:v1"],
    ["origin-unknown:v1", "origin-unknown:v1"],
  ])("carried provenance %s is recorded as %s", async (carried, recorded) => {
    const json = await (await accept(remotePayload({}, carried))).json() as { localQitemId: string };
    expect(createdProvenance(json.localQitemId)).toBe(recorded);
  });

  it("a sender id that differs from the entry's hostId is a config finding and a tag; the row is still accepted", async () => {
    const payload = remotePayload({ sourceSession: "orch@rig-a@host-renamed" });
    const res = await accept(payload, { senderHostId: "host-renamed" });
    expect(res.status).toBe(200);
    const json = await res.json() as { outcome: string; localQitemId: string; configFinding?: { code: string } };
    expect(json.outcome).toBe("accepted");
    expect(json.configFinding?.code).toBe("pull_sender_mismatch");
    const row = laptop.repo.getById(json.localQitemId)!;
    expect(row.sourceSession).toBe("orch@rig-a@dell");
    expect(row.tags).toEqual(expect.arrayContaining(["pull-sender-mismatch", "pull-sender-host:host-renamed"]));
  });

  it("a repeat accept is already-accepted (200) with the same local id and no second row", async () => {
    const first = await (await accept(remotePayload())).json() as { localQitemId: string };
    const res = await accept(remotePayload());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "already-accepted", localQitemId: first.localQitemId });
    expect(queueRows(laptop.db)).toBe(1);
    expect(count(laptop.db, "SELECT COUNT(*) c FROM events WHERE type = 'queue.created'")).toBe(1);
  });

  it("the same remote id with a different payload is a conflict (409) and no second row", async () => {
    const first = await (await accept(remotePayload())).json() as { localQitemId: string };
    const res = await accept(remotePayload({ body: "changed on the sender" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ outcome: "conflict", localQitemId: first.localQitemId });
    expect(queueRows(laptop.db)).toBe(1);
  });

  // #4345 item 14: the pull names the home its start check found; this daemon compares it with its own stored identity.
  describe("the home the pull checked at its start", () => {
    const storeHome = (hostId: string) => laptop.db.prepare(
      "INSERT INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, ?, 'x', 'x')").run(hostId);

    it("an accept that names this home is accepted, and the answer says the home matched", async () => {
      storeHome("home-laptop");
      const res = await accept(remotePayload(), { checkedHostId: "home-laptop" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ outcome: "accepted", checkedHostMatched: true });
      expect(queueRows(laptop.db)).toBe(1);
    });

    it("an accept that names another home is refused (409) before any other check, and nothing is written", async () => {
      storeHome("home-laptop");
      for (const entry of ["dell", "nobody"]) {
        const res = await accept(remotePayload(), { entry, checkedHostId: "home-other" });
        expect(res.status).toBe(409);
        const json = await res.json() as { error: string; message: string };
        expect(json.error).toBe("pull_home_changed");
        expect(json.message).toContain("this daemon is home 'home-laptop', not 'home-other'");
        expect(json.message).toContain("stays staged on the sender");
      }
      expect(queueRows(laptop.db)).toBe(0);
      expect(count(laptop.db, "SELECT COUNT(*) c FROM queue_pull_receipts")).toBe(0);
    });

    it("an accept that names no home, or reaches a daemon with no stored identity, is accepted as before, unchecked", async () => {
      const unstored = await (await accept(remotePayload(), { checkedHostId: "home-other" })).json() as Record<string, unknown>;
      expect(unstored).toMatchObject({ outcome: "accepted" });
      expect(unstored).not.toHaveProperty("checkedHostMatched");

      storeHome("home-laptop");
      const unnamed = await (await accept(remotePayload({ qitemId: "qitem-remote-2" }), {}, { qitemId: "qitem-remote-2" })).json() as Record<string, unknown>;
      expect(unnamed).toMatchObject({ outcome: "accepted" });
      expect(unnamed).not.toHaveProperty("checkedHostMatched");

      // Only text names a home: any other value is read as no home named.
      const other = await (await accept(remotePayload({ qitemId: "qitem-remote-3" }), { checkedHostId: 42 }, { qitemId: "qitem-remote-3" })).json() as Record<string, unknown>;
      expect(other).toMatchObject({ outcome: "accepted" });
      expect(other).not.toHaveProperty("checkedHostMatched");
      expect(queueRows(laptop.db)).toBe(3);
    });
  });
});

describe("full round trip: stage on the sender, accept on the laptop, ack back", () => {
  it("moves one row from the sender's stage to the laptop's queue, and the sender then lists nothing awaiting", async () => {
    const createdRes = await as("host-sender", () => create(sender, { ...BASE, hostId: "host-laptop", summary: "one line", nudge: false }));
    expect(createdRes.status).toBe(202);
    const created = await createdRes.json() as { qitemId: string };

    // The laptop lists over ssh (`rig queue staged --for host-laptop --json` on the sender).
    const listing = await (await as("host-sender", () => staged(sender, "?for=host-laptop"))).json() as
      { senderHostId: string; items: ListedItem[] };
    expect(listing.items).toHaveLength(1);
    const item = listing.items[0]!;

    // Accepted on the laptop's own daemon and database.
    const acceptRes = await as("host-laptop", () => pullPost(laptop, "accept", {
      entry: "dell", senderHostId: listing.senderHostId, item: { qitemId: item.qitemId, digest: item.digest, payload: item.payload },
    }));
    expect(acceptRes.status).toBe(200);
    const accepted = await acceptRes.json() as { outcome: string; localQitemId: string };
    expect(accepted.outcome).toBe("accepted");
    expect(laptop.repo.getById(accepted.localQitemId)).toMatchObject({
      sourceSession: "orch@rig-a@dell", destinationSession: "dev@rig-b", body: "do the thing", summary: "one line",
    });
    expect(queueRows(sender.db)).toBe(0);
    expect(laptop.fetchSpy).not.toHaveBeenCalled();
    expect(sender.fetchSpy).not.toHaveBeenCalled();

    // Acked back over ssh (`rig queue staged-ack --for host-laptop`).
    const ackRes = await as("host-sender", () => pullPost(sender, "v2/ack", {
      for: "host-laptop", expectedSenderHostId: "host-sender", acks: [{ qitemId: item.qitemId, digest: item.digest, localQitemId: accepted.localQitemId }],
    }));
    expect((await ackRes.json() as { results: unknown[] }).results).toEqual([{ qitemId: created.qitemId, outcome: "accepted" }]);

    const after = await (await as("host-sender", () => staged(sender, "?for=host-laptop"))).json() as { items: unknown[] };
    expect(after.items).toEqual([]);
    const all = await (await as("host-sender", () => staged(sender, "?for=laptop&state=accepted"))).json() as { items: ListedItem[] };
    expect(all.items).toEqual([expect.objectContaining({ qitemId: created.qitemId, state: "accepted", acceptedLocalQitemId: accepted.localQitemId })]);

    // A repeat pull after the ack creates nothing on the laptop.
    const repeat = await as("host-laptop", () => pullPost(laptop, "accept", {
      entry: "dell", senderHostId: listing.senderHostId, item: { qitemId: item.qitemId, digest: item.digest, payload: item.payload },
    }));
    expect(await repeat.json()).toEqual({ outcome: "already-accepted", localQitemId: accepted.localQitemId });
    expect(queueRows(laptop.db)).toBe(1);
  });
});
