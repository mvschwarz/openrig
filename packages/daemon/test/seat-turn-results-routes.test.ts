import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { HealthProjectionService } from "../src/domain/health-detectors.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { runStuckSweep } from "../src/domain/queue-stuck-sweep.js";
import { activityRoutes } from "../src/routes/activity.js";
import { healthRoutes } from "../src/routes/health.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createFullTestDb } from "./helpers/test-app.js";

let db: ReturnType<typeof createFullTestDb>;
afterEach(() => db.close());

function fixture(withOwner = true, home = "/local-instance") {
  db = createFullTestDb();
  // The queue's periodic sweep reconciles owed notices, so the fixture carries every migration.
  migrate(db, ALL_MIGRATIONS);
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
  const post = (sequence: number, turnMarker: string, reporterId: string | null = "first-run",
    occurredAt = "2026-12-03T08:00:00.000Z", turnEntryId?: string) => app.request("/activity/hooks", {
    method: "POST", headers: { authorization: "Bearer hook-token", "content-type": "application/json" },
    body: JSON.stringify({ eventFamily: "turn_result", runtime: "pi", sessionName, nodeId: seat.id,
      generation, sequence, reporterId: reporterId ?? undefined, turnMarker, occurredAt, ...(turnEntryId ? { turnEntryId } : {}) }),
  });
  const health = async () => (await app.request(`/health?scope_type=seat&scope_id=${seat.id}`)).json();
  const healthScope = async (query = "") => (await app.request(`/health${query ? `?${query}` : ""}`)).json();
  const notices = () => db.prepare("SELECT destination_session FROM queue_items ORDER BY qitem_id").all();
  const usageBatch = (...entries: Array<{ entryId: string; entryTimestamp: string; stopReason: string }>) => app.request("/activity/pi-usage", {
    method: "POST", headers: { authorization: "Bearer hook-token", "content-type": "application/json" },
    body: JSON.stringify({ sessionName, nodeId: seat.id, generation, piSessionId: "pi-native",
      facts: entries.map(entry => ({ ...entry, kind: "assistant", origin: "own", input: 0, output: 0 })) }),
  });
  const usage = (entryId: string, entryTimestamp: string, stopReason = "error") => usageBatch({ entryId, entryTimestamp, stopReason });
  return { queue, sessions, seat, owner, seatId: seat.id, occupy, post, health, healthScope, notices, usage, usageBatch };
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

it("delivers an owed notice from the queue sweep, with no new report and no health read", async () => {
  const { queue, post, health, notices } = fixture();
  const create = vi.spyOn(queue, "create").mockRejectedValueOnce(new Error("notice not written"));
  expect((await post(1, "error")).status).toBe(200);
  expect(notices()).toEqual([]);
  // A health read is a pure read: it must not retry delivery.
  await health();
  expect(create).toHaveBeenCalledTimes(1);
  expect(notices()).toEqual([]);
  await runStuckSweep({ db, queueRepo: queue });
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

it("keeps one notice when usage reports a failure before the live report for the same turn", async () => {
  const { usage, post, owner, notices } = fixture();
  // Pi's own entry stamp comes first; the live report lands at the turn's end, later.
  const entryAt = "2099-12-03T08:00:00.000Z";
  const liveAt = "2099-12-03T08:00:04.000Z";
  expect((await usage("usage-first", entryAt)).status).toBe(200);
  expect((await post(1, "error", "first-run", liveAt, "usage-first")).status).toBe(200);
  expect(notices()).toEqual([{ destination_session: owner }]);
});

it("keeps one notice when the live failure is delivered first and its usage error arrives stamped earlier", async () => {
  const { queue, usage, post, health, notices } = fixture();
  // Production order: the live report posts at the turn end, then Pi's usage entry arrives with an EARLIER
  // stamp for the same ending assistant message. The shared entry id is the turn's real identity.
  const liveAt = "2099-12-03T08:00:05.000Z";
  const entryAt = "2099-12-03T08:00:00.000Z";
  expect((await post(1, "error", "first-run", liveAt, "turn-live-first")).status).toBe(200);
  expect(notices()).toHaveLength(1);
  expect((await usage("turn-live-first", entryAt, "error")).status).toBe(200);
  expect((await usage("turn-live-first", entryAt, "error")).status).toBe(200);
  await health();
  await runStuckSweep({ db, queueRepo: queue });
  await health();
  expect(notices()).toHaveLength(1);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    state: "failed", counts: { failed: 1 }, history: { sampled: 1 }, failureNotices: { owed: 0 },
  } }] } });
});

it("does not notice a usage error while the live reporter still says retrying", async () => {
  const { usage, post, notices } = fixture();
  const retryAt = "2099-12-03T08:00:00.000Z";
  expect((await post(1, "retry", "first-run", retryAt)).status).toBe(200);
  expect((await usage("retry-error", retryAt)).status).toBe(200);
  expect(notices()).toEqual([]);
  expect((await post(2, "error", "first-run", "2099-12-03T08:01:00.000Z")).status).toBe(200);
  expect(notices()).toHaveLength(1);
});

it("does not notice a retry that later succeeds", async () => {
  const { usage, post, notices } = fixture();
  const at = "2099-12-03T08:00:00.000Z";
  expect((await post(1, "retry", "first-run", at)).status).toBe(200);
  expect((await usage("retry-ok", at)).status).toBe(200);
  expect((await post(2, "stop", "first-run", "2099-12-03T08:01:00.000Z")).status).toBe(200);
  expect(notices()).toEqual([]);
});

it("counts one turn once when both sources report the same success with different stamps", async () => {
  const { usage, post, health } = fixture();
  const entryAt = "2099-12-03T08:00:00.000Z";
  const liveAt = "2099-12-03T08:00:03.000Z";
  expect((await post(1, "stop", "first-run", liveAt, "one-success")).status).toBe(200);
  expect((await usage("one-success", entryAt, "stop")).status).toBe(200);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    state: "succeeded", counts: { failed: 0, succeeded: 1, stopped: 0 }, history: { sampled: 1 },
  } }] } });
});

it("counts consecutive failed turns separately but sends them as one failure episode", async () => {
  const { usage, post, health, notices } = fixture();
  // Both turns carry the same outcome and the very same clock reading; only the entry id says they are two
  //  turns, so nothing may be merged by the close times — the turn COUNT stays two. The NOTICE is one:
  //  the episode ends at a successful turn, not at each failed turn.
  const stamp = "2099-12-03T08:00:00.000Z";
  expect((await post(1, "error", "first-run", stamp, "turn-a")).status).toBe(200);
  expect((await usage("turn-a", stamp, "error")).status).toBe(200);
  expect((await post(2, "error", "first-run", stamp, "turn-b")).status).toBe(200);
  expect((await usage("turn-b", stamp, "error")).status).toBe(200);
  expect(notices()).toHaveLength(1);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    state: "failed", counts: { failed: 2 }, history: { sampled: 2 },
  } }] } });
  });

  it("ends the episode at a success only usage saw, between two live failures", async () => {
    const { usage, post, notices } = fixture();
    expect((await post(1, "error", "first-run", "2099-12-03T08:00:00.000Z", "live-first")).status).toBe(200);
    expect(notices()).toHaveLength(1);
    // The turn between the two failures succeeded, but only Pi's usage entry saw it.
    expect((await usage("usage-stop", "2099-12-03T08:00:05.000Z", "stop")).status).toBe(200);
    expect((await post(2, "error", "first-run", "2099-12-03T08:00:10.000Z", "live-second")).status).toBe(200);
    expect(notices()).toHaveLength(2);
  });

  it("keeps one reporter's own report order across the usage merge, even on a backwards clock", async () => {
    const { post, health, notices } = fixture();
    // The reporter's second turn succeeded but its clock ran backwards; the usage merge used to
    //  re-sort live rows by timestamp, flipping the two and showing the later success as a failure.
    expect((await post(1, "error", "first-run", "2099-12-03T08:00:05.000Z", "late-fail")).status).toBe(200);
    expect(notices()).toHaveLength(1);
    expect((await post(2, "stop", "first-run", "2099-12-03T08:00:00.000Z", "early-stop")).status).toBe(200);
    expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
      state: "succeeded", episode: null, counts: { failed: 1, succeeded: 1 },
    } }] } });
    expect(notices()).toHaveLength(1);
  });

  it("notices a failure on the continuing generation after an adoption", async () => {
    const { sessions, seat, owner, post, health, notices } = fixture();
    // An adoption registers a new tenure without replacing the occupant: the live reporter keeps
    //  its generation, and the health read follows it. The notice window used to pick the latest
    //  tenure's generation instead, so a failure health showed got no notice.
    sessions.mintOccupantTenure(seat.id, "adopt");
    expect((await post(1, "error", "first-run", "2099-12-03T08:00:00.000Z", "after-adopt")).status).toBe(200);
    expect(notices()).toEqual([{ destination_session: owner }]);
    expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: { state: "failed" } }] } });
  });

  it("reconstructs a notice whose write failed, after a later success, without a second notice", async () => {
    const { queue, owner, post, health, notices } = fixture();
    // The pending-notice write fails right after the failure row is stored: the report is still
    //  acknowledged, and nothing durable says the episode owes a notice.
    const realPrepare = db.prepare.bind(db);
    let failInsert = true;
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (failInsert && sql.includes("INSERT OR IGNORE INTO seat_turn_failure_notices_pending")) {
        failInsert = false;
        throw new Error("database is locked");
      }
      return realPrepare(sql);
    });
    expect((await post(1, "error", "first-run", "2099-12-03T08:00:00.000Z", "write-failed")).status).toBe(200);
    expect(notices()).toEqual([]);
    // The next turn succeeds before the sweep can recover anything: the stored failure remains,
    //  and the missed notice must still be reconstructable — exactly once for the episode.
    expect((await post(2, "stop", "first-run", "2099-12-03T08:00:10.000Z", "recovered")).status).toBe(200);
    expect(notices()).toEqual([{ destination_session: owner }]);
    expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
      state: "succeeded", failureNotices: { owed: 0 },
    } }] } });
    await runStuckSweep({ db, queueRepo: queue });
    expect(notices()).toHaveLength(1);
  });

it("ends a failure episode at a success: error, error, stop, error gives 3 counts and 2 notices", async () => {
  const { usage, post, health, notices } = fixture();
  // A different entry id per turn, the same id in both reports of one turn (the real event shape).
  //  Before the success: two failures counted, one notice. After the last error: three failures
  //  counted and two notices overall.
  const report = (sequence: number, entryId: string, marker: string, at: string) =>
    Promise.all([post(sequence, marker, "first-run", at, entryId), usage(entryId, at, marker)]);
  const t0 = "2099-12-03T08:00:00.000Z";
  await report(1, "err-1", "error", t0);
  await report(2, "err-2", "error", "2099-12-03T08:00:10.000Z");
  expect(notices()).toHaveLength(1);
  await report(3, "stop-3", "stop", "2099-12-03T08:00:20.000Z");
  expect(notices()).toHaveLength(1);
  await report(4, "err-4", "error", "2099-12-03T08:00:30.000Z");
  expect(notices()).toHaveLength(2);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    state: "failed", counts: { failed: 3, succeeded: 1 }, history: { sampled: 4 },
  } }] } });
});

it("sends one notice for a failure run longer than the display window", async () => {
  const { post, health, notices } = fixture();
  // The reviewer's repro at the notice level: 35 consecutive failures, each with its own entry id.
  //  The 32-row display window evicts the run's first failures; the stored episode the read carries
  //  must keep keying the SAME pending notice, so the whole run still owes exactly one.
  const stamp = (i: number) => new Date(Date.parse("2099-12-03T08:00:00.000Z") + i * 1000).toISOString();
  for (let i = 1; i <= 35; i++) {
    expect((await post(i, "error", "first-run", stamp(i), `entry-${i}`)).status).toBe(200);
  }
  expect(notices()).toHaveLength(1);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    state: "failed", counts: { failed: 32 }, history: { sampled: 32, limit: 32 },
  } }] } });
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

it("stores a retried older report the failed post held back, without replacing the newer success", async () => {
  const { post, health, notices } = fixture();
  // Failure 1's post failed transiently: the daemon never received it. Success 2 arrived.
  expect((await post(2, "stop", "first-run", "2099-12-03T08:00:10.000Z", "stop-2")).status).toBe(200);
  expect(notices()).toEqual([]);
  // The reporter's backlog retries failure 1: stored once as history, the current state stays the
  //  success, and the recovered failure is noticed — with no notice for the success.
  expect((await post(1, "error", "first-run", "2099-12-03T08:00:05.000Z", "fail-1")).status).toBe(200);
  expect(notices()).toHaveLength(1);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    state: "succeeded", episode: null, counts: { failed: 1, succeeded: 1 },
  } }] } });
  // A repeated retry of the same report changes nothing: no duplicate row, no second notice.
  expect((await post(1, "error", "first-run", "2099-12-03T08:00:05.000Z", "fail-1")).status).toBe(200);
  expect(notices()).toHaveLength(1);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: { history: { sampled: 2 } } }] } });
});

it("stores and notices an older unseen failure without a run ID or reporter ID", async () => {
  const { post, health, notices } = fixture();
  expect((await post(2, "stop", null, "2099-12-03T08:00:10.000Z")).status).toBe(200);
  expect(notices()).toHaveLength(0);

  expect((await post(1, "error", null, "2099-12-03T08:00:05.000Z")).status).toBe(200);

  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    state: "succeeded", episode: null, counts: { failed: 1, succeeded: 1 }, history: { sampled: 2 },
  } }] } });
  expect(notices()).toHaveLength(1);
});

it("keeps the existing notice when an older failure is recovered after a later usage success", async () => {
  const { post, usage, health, notices } = fixture();
  expect((await post(2, "error", "first-run", "2099-12-03T08:00:10.000Z", "fail-2")).status).toBe(200);
  expect((await usage("usage-stop", "2099-12-03T08:00:15.000Z", "stop")).status).toBe(200);
  expect(notices()).toHaveLength(1);

  expect((await post(1, "error", "first-run", "2099-12-03T08:00:05.000Z", "fail-1")).status).toBe(200);

  expect(notices()).toHaveLength(1);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    state: "succeeded", episode: null, counts: { failed: 2, succeeded: 1 },
  } }] } });
});

it("splits two stored failures when one usage batch reports two successes between them", async () => {
  const { post, usageBatch, health, notices } = fixture();
  expect((await post(1, "error", "first-run", "2099-12-03T08:00:05.000Z")).status).toBe(200);
  expect((await post(4, "error", "first-run", "2099-12-03T08:00:20.000Z")).status).toBe(200);
  expect(notices()).toHaveLength(1);
  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: { episode: 1 } }] } });

  expect((await usageBatch(
    { entryId: "stop-2", entryTimestamp: "2099-12-03T08:00:10.000Z", stopReason: "stop" },
    { entryId: "stop-3", entryTimestamp: "2099-12-03T08:00:15.000Z", stopReason: "stop" },
  )).status).toBe(200);

  expect(await health()).toMatchObject({ turnResults: { seats: [{ turnResults: {
    episode: 4, counts: { failed: 2, succeeded: 2 },
  } }] } });
  expect(notices()).toHaveLength(2);
});

it.each([["success first", true], ["success late", false]] as const)(
  "keeps the after-success episode stable through window rollover (%s)", async (_name, successFirst) => {
  const { post, usage, health, notices } = fixture();
  const stamp = (i: number) => new Date(Date.parse("2099-12-03T08:00:00.000Z") + i * 1000).toISOString();
  expect((await post(1, "error", "first-run", stamp(1), "live-first")).status).toBe(200);
  expect(notices()).toHaveLength(1);
  const usageSuccess = () => usage("usage-stop", stamp(2), "stop");
  if (successFirst) await usageSuccess();
  expect((await post(2, "error", "first-run", stamp(3), "live-second")).status).toBe(200);
  if (!successFirst) await usageSuccess();
  expect(notices()).toHaveLength(2);
  // Failures through sequence 36: the 32-row live window evicts the run's early failures while
  //  the usage-only success stays visible. The second episode keeps ONE key — the notice count
  //  stays 2 in both arrival orders, and the health read's episode never moves.
  const episodes = new Set<unknown>();
  for (let sequence = 3; sequence <= 36; sequence++) {
    expect((await post(sequence, "error", "first-run", stamp(sequence), `entry-${sequence}`)).status).toBe(200);
    expect(notices()).toHaveLength(2);
    const seat = ((await health()) as { turnResults: { seats: Array<{ turnResults: { episode: unknown } }> } })
      .turnResults.seats[0]!;
    episodes.add(seat.turnResults.episode);
  }
  expect(episodes.size).toBe(1);
});
