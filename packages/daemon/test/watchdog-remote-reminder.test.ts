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
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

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
  return { typed, recorded, run };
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

  it("is staged here for a host that pulls, and the same occurrence again is the same staged row", async () => {
    const d = daemon();
    const f = deliverVia(d.app);
    expect(await f.run("dev@rig-c@pull-c")).toMatchObject({ status: "ok", code: "queued_as_row" });
    expect(await f.run("dev@rig-c@pull-c")).toMatchObject({ status: "ok", code: "queued_as_row" });
    expect((d.db.prepare("SELECT COUNT(*) AS n FROM queue_pull_staged").get() as { n: number }).n).toBe(1);
    expect(d.fetchSpy).not.toHaveBeenCalled();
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
