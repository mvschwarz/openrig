// A watchdog reminder for a seat on another installation goes through this daemon's own queue create with the host named,
// as `rig queue create --host` does: pushed to a host that receives by push, staged here for one that pulls. The row's id is
// the occurrence's, and any row that id already holds there (a create whose answer was lost, even one since completed) is
// that occurrence, never a reason to make another. The receiving host wakes the seat as OpenRig's own notice.
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { queueRoutes } from "../src/routes/queue.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import { levelAdmits } from "../src/domain/seat-delivery-guard.js";
import { makeWatchdogDeliver, remoteSeatOfTarget, type RemoteReminderRow } from "../src/domain/watchdog-delivery.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { getStagedPull } from "../src/domain/queue-pull.js";
import { withWatchdogReceipts } from "../src/domain/watchdog-delivery-receipts.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const LOCAL = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
async function as<T>(hostId: string, fn: () => T | Promise<T>): Promise<T> {
  setSelfHostId(hostId);
  try { return await fn(); } finally { setSelfHostId(null); }
}

const REGISTRY: HostRegistry = {
  hosts: [{ id: "push-b", transport: "http", url: "http://push-b:7433" }],
  pullReceivers: [{ id: "pull-c", hostId: "host-pull-c", queue_delivery: "pull" }],
};

function daemon(registry: HostRegistry = REGISTRY, answer: () => Response = () => new Response(JSON.stringify({ qitemId: "qitem-there", state: "pending" }), { status: 201 })) {
  const db = cloneAllMigrationsTestDb();
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
  repo.attachOutbox(new OutboxHandler(db));
  const fetchSpy = vi.fn(async () => answer());
  const app = new Hono();
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("eventBus", bus);
    set("queueRepo", repo);
    set("hostRegistryLoader", () => ({ ok: true, registry }));
    set("remoteFetchImpl", fetchSpy);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  return { db, repo, app, fetchSpy };
}

/** The delivery wired as startup wires it: through the daemon's own create, from OpenRig's own sender. */
function deliverVia(app: Hono) {
  const typed: string[] = [];
  const recorded: unknown[] = [];
  const deliver = makeWatchdogDeliver({
    sessionTransport: { send: async (session: string) => { typed.push(session); return { ok: true, sessionName: session, sent: true }; } },
    wakeReceiverFor: () => "unroutable",
    remoteSeatOf: (target: string) => remoteSeatOfTarget(target, (hostId) => hostId === "host-a"),
    queueReminderOnHost: async (row: RemoteReminderRow) => {
      const res = await app.request("/api/queue/create", { method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "daemon@kernel" }, body: JSON.stringify(row) });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
  } as never);
  const run = (target: string, occurrenceId = "occ-1") => deliver({ targetSession: target, message: "Check the release notes.",
    recordQueueDelivery: (d: unknown) => recorded.push(d) } as never, { jobId: "job-1", policy: "periodic-reminder", occurrenceId });
  return { typed, recorded, run, deliver };
}

describe("a watchdog reminder for a seat on another installation", () => {
  it("is pushed to a host that receives by push, as one row with its wake, and nothing is typed here", async () => {
    const d = daemon();
    const f = deliverVia(d.app);
    expect(await f.run("dev@rig-b@push-b")).toMatchObject({ status: "ok", code: "queued_as_row", queuedQitemId: "qitem-there" });
    expect(d.fetchSpy).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String((d.fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(sent).toMatchObject({ destinationSession: "dev@rig-b", summary: "Watchdog (periodic-reminder): Check the release notes.",
      tags: expect.arrayContaining(["watchdog", "watchdog-job:job-1", "policy:periodic-reminder"]) });
    expect(sent.qitemId).toMatch(/occ-1/);
    expect(f.typed).toEqual([]);
  });

  // Staged for a host that pulls is not a confirmed delivery until that host's acknowledgement of collecting it is recorded
  // here. Before that the try settles as not delivered, nothing typed here, and every try is the same staged row; the try
  // after the acknowledgement is the delivery.
  // The receiving host accepts the staged row through its pull route and wakes the seat as OpenRig's own notice.
  it("is staged for a host that pulls, a delivery once its collection is acknowledged here; the pulled row wakes as OpenRig's", async () => {
    const d = daemon();
    const f = deliverVia(d.app);
    const waiting = await as("host-sender", () => f.run("dev@rig-c@pull-c"));
    expect(waiting).toMatchObject({ status: "failed", sent: false, inputPhase: "not_reached" });
    expect((waiting as { error: string }).error).toContain("its collection isn't confirmed here yet");
    expect(await as("host-sender", () => f.run("dev@rig-c@pull-c"))).toMatchObject({ status: "failed" });
    expect((d.db.prepare("SELECT COUNT(*) AS n FROM queue_pull_staged").get() as { n: number }).n).toBe(1);
    expect(f.recorded).toEqual([]);
    expect(d.fetchSpy).not.toHaveBeenCalled();
    const id = (d.db.prepare("SELECT qitem_id FROM queue_pull_staged").get() as { qitem_id: string }).qitem_id;
    const staged = getStagedPull(d.db, id)!;

    // The pulling host collects it through its own accept route.
    const receiver = daemon({ hosts: [{ id: "dell", hostId: "host-sender", transport: "ssh", target: "dell.local", queue_pull: true }] });
    const accepted = await as("host-pull-c", () => receiver.app.request("/api/queue/pull/accept", { method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry: "dell", senderHostId: "host-sender", item: { qitemId: id, digest: staged.digest, payload: staged.payload } }) }, LOCAL));
    expect(accepted.status).toBe(200);
    const { localQitemId } = await accepted.json() as { localQitemId: string };
    const tags = JSON.parse((receiver.db.prepare("SELECT tags FROM outbox_entries WHERE outbox_id = ?").get(`wake-intent-${localQitemId}`) as { tags: string }).tags) as string[];
    expect(tags).toContain("queue:wake-trigger:openrig");
    const reminder = { source: tags.includes("queue:wake-trigger:openrig") ? "openrig" as const : "agent" as const, urgent: false };
    expect(levelAdmits("queue-only", reminder)).toBe(false);
    expect(levelAdmits("openrig-urgent", reminder)).toBe(true);

    // Collected there, but its acknowledgement hasn't reached the sender: the try isn't a confirmed delivery, and its words
    // say collection may already have happened, never that it hasn't.
    const unconfirmed = await as("host-sender", () => f.run("dev@rig-c@pull-c"));
    expect(unconfirmed).toMatchObject({ status: "failed", sent: false, inputPhase: "not_reached" });
    expect((unconfirmed as { error: string }).error).toContain("may have and its acknowledgement hasn't arrived");
    expect((unconfirmed as { error: string }).error).toContain("Nothing was typed here");
    expect(f.recorded).toEqual([]);

    // The sender records that collection (the receiver's acknowledgement), and the next try of the occurrence is delivered.
    const ack = await as("host-sender", () => d.app.request("/api/queue/pull/v2/ack", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ for: "pull-c", expectedSenderHostId: "host-sender", acks: [{ qitemId: id, digest: staged.digest, localQitemId }] }) }, LOCAL));
    expect((await ack.json() as { results: Array<{ outcome: string }> }).results[0]!.outcome).toBe("accepted");
    expect(await as("host-sender", () => f.run("dev@rig-c@pull-c"))).toMatchObject({ status: "ok", code: "queued_as_row", queuedQitemId: id });
    expect(f.recorded).toHaveLength(1);
    expect(f.typed).toEqual([]);
  });

  // A create that went through while its answer was lost, and whose row the seat then finished: the same occurrence's retry
  // finds that row (done) and counts it, with no second row and no second wake.
  it("a lost answer, then the row completed there, then the retry: it's this occurrence, never another row", async () => {
    let call = 0;
    // The first answer: the host took the create (201), then the connection dropped while its body was read.
    const d = daemon(REGISTRY, () => ++call === 1
      ? new Response(new ReadableStream({ start(controller) { controller.error(new Error("connection reset")); } }), { status: 201 })
      : new Response(JSON.stringify({ qitemId: "qitem-there", state: "done" }), { status: 200 }));
    const f = deliverVia(d.app);
    const first = await f.run("dev@rig-b@push-b");
    expect(first).toMatchObject({ status: "failed", sent: false, inputPhase: "not_reached" });
    expect((first as { error: string }).error).toContain("may have been created");
    expect((first as { error: string }).error).toContain("Nothing was typed here");
    expect(await f.run("dev@rig-b@push-b")).toMatchObject({ status: "ok", queuedQitemId: "qitem-there" });
    const ids = d.fetchSpy.mock.calls.map((c) => JSON.parse(String((c as unknown as [string, RequestInit])[1].body)).qitemId);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(f.recorded).toHaveLength(1);
  });
});

describe("the receiving host", () => {
  const receive = (sender: string) => {
    const d = daemon({ hosts: [] });
    return d.app.request("/api/queue/create", { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": sender },
      body: JSON.stringify({ sourceSession: sender, destinationSession: "dev@rig-b", body: "Check the release notes.", summary: "Watchdog reminder" }) })
      .then(async (res) => ({ d, res, row: await res.json() as { qitemId: string } }));
  };
  const intentTags = (db: Database.Database, qitemId: string) =>
    JSON.parse((db.prepare("SELECT tags FROM outbox_entries WHERE outbox_id = ?").get(`wake-intent-${qitemId}`) as { tags: string | null })?.tags ?? "[]") as string[];

  // Its wake is OpenRig's, as the same reminder created on its own host would be, so the seat's guard admits it as OpenRig's
  // notice: held at queue-only, typed at openrig-urgent (the guard reads the trigger from this tag).
  it("wakes the seat with an OpenRig notice for another host's daemon, and an agent's row as an agent's", async () => {
    const remote = await receive("daemon@kernel@host-a");
    expect(remote.res.status).toBeLessThan(300);
    expect(intentTags(remote.d.db, remote.row.qitemId)).toContain("queue:wake-trigger:openrig");
    const agent = await receive("orch@rig-a@host-a");
    expect(intentTags(agent.d.db, agent.row.qitemId)).not.toContain("queue:wake-trigger:openrig");
    const source = (tags: string[]) => tags.includes("queue:wake-trigger:openrig") ? "openrig" as const : "agent" as const;
    const reminder = { source: source(intentTags(remote.d.db, remote.row.qitemId)), urgent: false };
    expect(levelAdmits("queue-only", reminder)).toBe(false);
    expect(levelAdmits("openrig-urgent", reminder)).toBe(true);
    const agentRow = { source: source(intentTags(agent.d.db, agent.row.qitemId)), urgent: false };
    expect(levelAdmits("queue-only", agentRow)).toBe(true);
    expect(levelAdmits("openrig-urgent", agentRow)).toBe(false);
  });
});

// The watchdog's own retry lifetime applies to a staged reminder as to any other: its tries end by the ordinary budget, the
// staged row stays for the pulling host, and a later acknowledgement doesn't reopen the ended occurrence.
describe("a reminder staged for a pulling host, through the receipt accounting", () => {
  it("ends after its ordinary tries while the stage stays to collect; a later acknowledgement doesn't reopen it", async () => {
    const d = daemon();
    const f = deliverVia(d.app);
    let deliveries = 0;
    const counted = (async (request: never, source: never) => { deliveries++; return as("host-sender", () => (f.deliver as (r: never, s: never) => Promise<unknown>)(request, source)); });
    const receipts = withWatchdogReceipts(counted as never, { outbox: new OutboxHandler(d.db), retryIntervalSeconds: 300, retryCap: 1 });
    const source = { policy: "periodic-reminder", jobId: "job-1", occurrenceId: "occ-life" } as never;
    const request = { targetSession: "dev@rig-c@pull-c", message: "Check the release notes." } as never;
    vi.useFakeTimers({ toFake: ["Date"] });
    const later = () => vi.setSystemTime(Date.now() + 301_000);
    try {
      const first = await receipts(request, source) as { status: string; nextAction?: string };
      expect(first.status).toBe("failed");
      expect(first.nextAction).toContain("remains owed");
      later();
      const second = await receipts(request, source) as { status: string; nextAction?: string };
      expect(second.status).toBe("failed");
      expect(second.nextAction).toContain("retry budget exhausted");
      expect(deliveries).toBe(2);
      // The stage stays for that host to collect.
      const staged = d.db.prepare("SELECT qitem_id, accepted_at FROM queue_pull_staged").all() as Array<{ qitem_id: string; accepted_at: string | null }>;
      expect(staged).toHaveLength(1);
      expect(staged[0]!.accepted_at).toBeNull();
      // A later acknowledgement records the collection on the stage only; the ended occurrence stays ended.
      const { digest } = getStagedPull(d.db, staged[0]!.qitem_id)!;
      const ack = await as("host-sender", () => d.app.request("/api/queue/pull/v2/ack", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ for: "pull-c", expectedSenderHostId: "host-sender", acks: [{ qitemId: staged[0]!.qitem_id, digest, localQitemId: "qitem-there" }] }) }, LOCAL));
      expect((await ack.json() as { results: Array<{ outcome: string }> }).results[0]!.outcome).toBe("accepted");
      later();
      expect(await receipts(request, source)).toMatchObject({ status: "failed" });
      expect(deliveries).toBe(2);
    } finally { vi.useRealTimers(); }
  });
});
