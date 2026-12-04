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
import { createFullTestDb } from "./helpers/test-app.js";

let db: ReturnType<typeof createFullTestDb>;
afterEach(() => db.close());

function fixture() {
  db = createFullTestDb();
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
  rigs.addEdge(rig.id, lead.id, seat.id, "delegates_to");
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
  app.route("/health", healthRoutes());
  const post = (sequence: number, turnMarker: string, reporterId = "first-run") => app.request("/activity/hooks", {
    method: "POST", headers: { authorization: "Bearer hook-token", "content-type": "application/json" },
    body: JSON.stringify({ eventFamily: "turn_result", runtime: "pi", sessionName, nodeId: seat.id,
      generation, sequence, reporterId, turnMarker, occurredAt: "2026-12-03T08:00:00.000Z" }),
  });
  const health = async () => (await app.request(`/health?scope_type=seat&scope_id=${seat.id}`)).json();
  const notices = () => db.prepare("SELECT destination_session FROM queue_items ORDER BY qitem_id").all();
  return { queue, owner, occupy, post, health, notices };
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
