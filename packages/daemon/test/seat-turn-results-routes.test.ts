import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { HealthProjectionService } from "../src/domain/health-detectors.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { activityRoutes } from "../src/routes/activity.js";
import { healthRoutes } from "../src/routes/health.js";
import { piUsageEntriesSchema } from "../src/db/migrations/107_pi_usage_entries.js";
import { createFullTestDb } from "./helpers/test-app.js";

let db: ReturnType<typeof createFullTestDb>;
afterEach(() => db.close());

function fixture(withOwner = true, home = "/local-instance") {
  db = createFullTestDb();
  // The shared fixture omits the cost view; this suite exercises its usage-fact path.
  db.exec(piUsageEntriesSchema.sql);
  const rigs = new RigRepository(db);
  const sessions = new SessionRegistry(db);
  const eventBus = new EventBus(db);
  const queue = new QueueRepository(db, eventBus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  const rig = rigs.createRig("turn-results");
  const seat = rigs.addNode(rig.id, "dev.worker", { runtime: "pi" });
  const lead = rigs.addNode(rig.id, "dev.lead", { runtime: "pi" });
  const sessionName = "dev-worker@turn-results";
  const owner = "dev-lead@turn-results";
  const occupy = () => sessions.updateStatus(sessions.registerSession(seat.id, sessionName).id, "running");
  occupy();
  sessions.updateStatus(sessions.registerSession(lead.id, owner).id, "running");
  if (withOwner) rigs.addEdge(rig.id, lead.id, seat.id, "delegates_to");
  const generation = sessions.currentOccupantTenure(seat.id)?.generationUuid;
  const store = new AgentActivityStore({ db, eventBus });
  const app = new Hono<{ Variables: { agentActivityStore: AgentActivityStore; activityHookToken: string;
    sessionRegistry: SessionRegistry; queueRepo: QueueRepository; healthProjection: HealthProjectionService } }>();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore", store);
    c.set("activityHookToken", "hook-token");
    c.set("sessionRegistry", sessions);
    c.set("queueRepo", queue);
    c.set("healthProjection", new HealthProjectionService([]));
    await next();
  });
  app.route("/activity", activityRoutes);
  app.route("/health", healthRoutes({ home }));
  const post = (sequence: number, turnMarker: string, reporterId = "first-run") => app.request("/activity/hooks", {
    method: "POST", headers: { authorization: "Bearer hook-token", "content-type": "application/json" },
    body: JSON.stringify({ eventFamily: "turn_result", runtime: "pi", sessionName, nodeId: seat.id,
      generation, sequence, reporterId, turnMarker, occurredAt: "2026-12-03T08:00:00.000Z" }),
  });
  const health = async () => (await app.request(`/health?scope_type=seat&scope_id=${seat.id}`)).json();
  const healthScope = async (query = "") => (await app.request(`/health${query ? `?${query}` : ""}`)).json();
  const notices = () => db.prepare("SELECT destination_session FROM queue_items ORDER BY qitem_id").all();
  const usage = (entryId: string, entryTimestamp: string) => app.request("/activity/pi-usage", {
    method: "POST", headers: { authorization: "Bearer hook-token", "content-type": "application/json" },
    body: JSON.stringify({ sessionName, nodeId: seat.id, generation, piSessionId: "pi-native",
      facts: [{ entryId, entryTimestamp, kind: "assistant", origin: "own", input: 0, output: 0, stopReason: "error" }] }),
  });
  return { queue, owner, seatId: seat.id, occupy, post, health, healthScope, notices, usage };
}

it("accepts a restarted reporter's first success without reopening on an old duplicate", async () => {
  const { post, health, notices } = fixture();
  await post(39, "error");
  await post(40, "error");
  await post(1, "stop", "new-run");
  await post(40, "error");

  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    state: "succeeded", episode: null, counts: { failed: 2, succeeded: 1 },
  } }] } });
  expect(notices()).toHaveLength(1);
  await post(2, "error", "new-run");
  expect(notices()).toHaveLength(2);
});

it("keeps turn results separate from activity and routes one notice per failure episode", async () => {
  const { owner, occupy, post, health, notices } = fixture();
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: { state: "no-sample" } }] } });
  expect((await post(1, "retry")).status).toBe(200);
  expect(notices()).toEqual([]);
  expect((await post(2, "error")).status).toBe(200);
  await post(2, "error");
  await post(3, "error");
  expect(notices()).toEqual([{ destination_session: owner }]);
  expect(db.prepare("SELECT COUNT(*) AS count FROM events WHERE type='agent.activity'").get()).toEqual({ count: 0 });
  await post(4, "stop");
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: { state: "succeeded", counts: { failed: 3 } } }] } });
  await post(5, "error");
  expect(notices()).toHaveLength(2);
  occupy();
  expect((await post(6, "error")).status).toBe(409);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: { state: "no-sample" } }] } });
});

it.each([[1, "error"], [2, "stop"]] as const)("retries a rejected failure notice on a later report (%i, %s)", async (sequence, marker) => {
  const { queue, owner, post, health, notices } = fixture();
  const create = vi.spyOn(queue, "create").mockRejectedValueOnce(new Error("notice not written"));
  expect((await post(1, "error")).status).toBe(200);
  expect(notices()).toEqual([]);

  expect((await post(sequence, marker)).status).toBe(200);

  expect(notices()).toEqual([{ destination_session: owner }]);
  expect(create.mock.calls.map(([input]) => input.qitemId)).toEqual([
    expect.stringMatching(/^qitem-seat-turn-failure-/), create.mock.calls[0]?.[0].qitemId,
  ]);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    state: marker === "stop" ? "succeeded" : "failed", episode: marker === "stop" ? null : 1, counts: { failed: 1 },
  } }] } });
});

it("keeps a failed queue write visibly owed while the queue is unavailable", async () => {
  const { queue, post, health, notices } = fixture();
  vi.spyOn(queue, "create").mockRejectedValue(new Error("notice not written"));
  expect((await post(1, "error")).status).toBe(200);
  expect(notices()).toEqual([]);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    failureNotices: { owed: 1, reasons: ["queue unavailable"] },
  } }] } });
});

it("writes exactly one notice once the queue recovers, with no new turn result", async () => {
  const { queue, post, health, notices } = fixture();
  const create = vi.spyOn(queue, "create").mockRejectedValueOnce(new Error("notice not written"));
  expect((await post(1, "error")).status).toBe(200);
  expect(notices()).toEqual([]);
  await health();
  expect(create).toHaveBeenCalledTimes(2);
  expect(notices()).toHaveLength(1);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    failureNotices: { owed: 0, reasons: [] },
  } }] } });
});

it("writes a notice for a usage-only failure once", async () => {
  const { usage, owner, notices } = fixture();
  const timestamp = "2099-12-03T08:00:00.000Z";
  expect((await usage("failed-turn", timestamp)).status).toBe(200);
  expect((await usage("failed-turn", timestamp)).status).toBe(200);
  expect(notices()).toEqual([{ destination_session: owner }]);
});

it("shows that no notice was sent when no escalation owner is declared", async () => {
  const { post, health, notices } = fixture(false);
  expect((await post(1, "error")).status).toBe(200);
  expect(notices()).toEqual([]);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    failureNotices: { owed: 1, reasons: ["no escalation owner"] },
  } }] } });
});

it("includes local seats for the local instance id and for an unscoped instance read", async () => {
  const { post, seatId, healthScope } = fixture();
  await post(1, "stop");
  const local = await healthScope("scope_type=instance&scope_id=/local-instance") as { turnResults: { seats: Array<{ nodeId: string }> } };
  expect(local.turnResults.seats.map(seat => seat.nodeId)).toContain(seatId);
  const unscoped = await healthScope("limit=100") as { turnResults: { seats: Array<{ nodeId: string }> } };
  expect(unscoped.turnResults.seats.map(seat => seat.nodeId)).toContain(seatId);
});

it("leaves local seats out of an unrelated instance id", async () => {
  const { post, healthScope } = fixture();
  await post(1, "stop");
  const projection = await healthScope("scope_type=instance&scope_id=/another-instance") as { turnResults?: { seats: unknown[] } };
  expect(projection.turnResults?.seats).toEqual([]);
});
