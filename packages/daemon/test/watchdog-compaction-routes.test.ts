import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { contextUsageWatchdogSchema } from "../src/db/migrations/074_context_usage_watchdog.js";
import { contextUsageWatchdogGenerationSchema } from "../src/db/migrations/075_context_usage_watchdog_generation.js";
import { idleGateFiredConditionSchema } from "../src/db/migrations/078_idle_gate_fired_condition.js";
import { contextUsageWatchdogUnitsSchema } from "../src/db/migrations/124_context_usage_watchdog_units.js";
import { watchdogCompactionUnitsSchema } from "../src/db/migrations/214_watchdog_compaction_units.js";
import { EventBus } from "../src/domain/event-bus.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { watchdogRoutes } from "../src/routes/watchdog.js";

/** Issue #4219 — POST /register with the count and floor units. */
describe("POST /api/watchdog/register with count and floor units", () => {
  let db: Database.Database, jobsRepo: WatchdogJobsRepository, app: Hono;
  const spec = (context = "") => `policy: context-usage-threshold\ntarget:\n  session: alice@rig\n${context ? `context:\n${context}` : ""}`;
  const body = (extra: Record<string, unknown>) => ({ policy: "context-usage-threshold", specYaml: spec(), targetSession: "alice@rig", intervalSeconds: 60, registeredBySession: "ops@kernel", ...extra });
  const post = (payload: Record<string, unknown>) => app.request("/api/watchdog/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema, contextUsageWatchdogSchema, contextUsageWatchdogGenerationSchema,
      idleGateFiredConditionSchema, contextUsageWatchdogUnitsSchema, watchdogCompactionUnitsSchema]);
    const bus = new EventBus(db);
    jobsRepo = new WatchdogJobsRepository(db);
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("eventBus" as never, bus);
      c.set("watchdogJobsRepo" as never, jobsRepo);
      c.set("watchdogHistoryLog" as never, new WatchdogHistoryLog(db));
      await next();
    });
    app.route("/api/watchdog", watchdogRoutes());
  });
  afterEach(() => db.close());

  it("stores a count unit from the body, and a floor unit from the spec's context block, with no transcript file", async () => {
    const count = await post(body({ thresholdCompactions: 4 }));
    expect(count.status).toBe(201);
    expect(await count.json()).toMatchObject({ thresholdCompactions: 4, thresholdFloorTokens: null, thresholdBytes: null, watchedFilePath: null });
    const floor = await post(body({ specYaml: spec("  threshold_floor_tokens: 60000\n") }));
    expect(floor.status).toBe(201);
    expect(await floor.json()).toMatchObject({ thresholdFloorTokens: 60000, thresholdCompactions: null });
    const fromSpec = await post(body({ specYaml: spec("  threshold_compactions: 2\n"), thresholdCompactions: 5 }));
    expect(await fromSpec.json()).toMatchObject({ thresholdCompactions: 5 });
  });

  it.each([[{ thresholdCompactions: 3, thresholdFloorTokens: 1000 }], [{ thresholdCompactions: 3, thresholdTokens: 1000 }], [{ thresholdFloorTokens: 1000, thresholdPercent: 50 }]])("refuses two units together: %j", async (units) => {
    const res = await post(body(units));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "threshold_invalid" });
    expect(jobsRepo.listAll()).toEqual([]);
  });

  it.each([0, -3, 1.5, 2 ** 60, "3"])("refuses %j as a count", async (bad) => {
    const res = await post(body({ thresholdCompactions: bad }));
    expect(res.status).toBe(400);
    expect(jobsRepo.listAll()).toEqual([]);
  });

  it("ignores the units for another policy", async () => {
    const res = await post({ policy: "periodic-reminder", specYaml: "policy: periodic-reminder\ntarget: alice@rig\ncontext:\n  message: ping\n",
      targetSession: "alice@rig", intervalSeconds: 60, registeredBySession: "ops@kernel", thresholdCompactions: 3 });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ thresholdCompactions: null });
  });
});
