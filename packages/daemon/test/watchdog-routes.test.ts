import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { EventBus } from "../src/domain/event-bus.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { watchdogRoutes } from "../src/routes/watchdog.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";

function buildApp(opts: {
  eventBus: EventBus;
  jobsRepo: WatchdogJobsRepository;
  historyLog: WatchdogHistoryLog;
  policyEngine?: WatchdogPolicyEngine;
}): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus" as never, opts.eventBus);
    c.set("watchdogJobsRepo" as never, opts.jobsRepo);
    c.set("watchdogHistoryLog" as never, opts.historyLog);
    c.set("watchdogPolicyEngine" as never, opts.policyEngine);
    await next();
  });
  app.route("/api/watchdog", watchdogRoutes());
  return app;
}

describe("watchdog routes (PL-004 Phase C)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let jobsRepo: WatchdogJobsRepository;
  let log: WatchdogHistoryLog;
  let app: Hono;

  const validRegisterBody = {
    policy: "periodic-reminder",
    specYaml:
      "policy: periodic-reminder\ntarget: alice@rig\ninterval_seconds: 60\ncontext:\n  target:\n    session: alice@rig\n  message: ping\n",
    targetSession: "alice@rig",
    intervalSeconds: 60,
    registeredBySession: "ops@kernel",
  };

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
    bus = new EventBus(db);
    jobsRepo = new WatchdogJobsRepository(db);
    log = new WatchdogHistoryLog(db);
    app = buildApp({ eventBus: bus, jobsRepo, historyLog: log });
  });

  afterEach(() => db.close());

  it.each([[], [[1]], false, true])("POST /register rejects an unbindable scan cadence before insertion or overwrite: %j", async value => {
    const send = () => app.request("/api/watchdog/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, scanIntervalSeconds: value }),
    });
    const first = await send();
    expect(first.status).toBe(400);
    expect(await first.json()).toMatchObject({ error: "interval_invalid", message: expect.stringContaining("scan_interval_seconds") });
    expect(jobsRepo.listAll()).toEqual([]);
    const original = jobsRepo.register({ ...validRegisterBody, scanIntervalSeconds: 7 });
    const retry = await send();
    expect(retry.status).toBe(400);
    expect(jobsRepo.listAll()).toEqual([original]);
  });

  it.each([[1, 1], ["1.5", 1.5], ["", ""], [null, null]])("POST /register preserves successful single-element scan array: %j", async (value, stored) => {
    const response = await app.request("/api/watchdog/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, scanIntervalSeconds: [value] }),
    });
    expect(response.status).toBe(201);
    expect((await response.json()).scanIntervalSeconds).toBe(stored);
    expect(jobsRepo.listAll()[0]?.scanIntervalSeconds).toBe(stored);
  });

  it("direct registration keeps a named validation error for an invalid bigint array", () => {
    expect(() => jobsRepo.register({ ...validRegisterBody, scanIntervalSeconds: [1n, 2n] as never }))
      .toThrow(/scan_interval_seconds.*1,2/);
    expect(jobsRepo.listAll()).toEqual([]);
  });

  it("POST /register records the wire sender as registeredBySession, superseding the body claim", async () => {
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-openrig-session": "seat@rig" },
      body: JSON.stringify({ ...validRegisterBody, registeredBySession: "body-claim@kernel" }),
    });
    expect(res.status).toBe(201);
    const job = (await res.json()) as { registeredBySession: string };
    expect(job.registeredBySession).toBe("seat@rig");
  });

  it("POST /register over a stopped parked-owner-consumer job replaces it and names it (#3437)", async () => {
    const body = {
      policy: "parked-owner-consumer",
      specYaml: "policy: parked-owner-consumer\ntarget:\n  session: parked-owner-consumer@demo\ncontext:\n  rig: demo\n",
      targetSession: "parked-owner-consumer@demo",
      intervalSeconds: 120,
      registeredBySession: "ops@kernel",
    };
    const stopped = jobsRepo.ensureAutoRegistration({ ...body, registeredBySession: "daemon@kernel" });
    jobsRepo.stop(stopped.jobId);
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(201);
    const job = (await res.json()) as { jobId: string; state: string; replaced: unknown };
    expect(job).toMatchObject({ state: "active", replaced: [{ jobId: stopped.jobId, state: "stopped" }] });
    expect(jobsRepo.getById(stopped.jobId)?.state).toBe("terminal");
    expect(jobsRepo.ensureAutoRegistration({ ...body, registeredBySession: "daemon@kernel" }).jobId).toBe(job.jobId);
  });

  it("POST /register without a wire header keeps the body's registeredBySession", async () => {
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validRegisterBody),
    });
    expect(res.status).toBe(201);
    const job = (await res.json()) as { registeredBySession: string };
    expect(job.registeredBySession).toBe("ops@kernel");
  });

  it("POST /register rejects an uncomputable scan cadence with a named error", async () => {
    const response = await app.request("/api/watchdog/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, scanIntervalSeconds: "invalid" }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).message).toMatch(/scan_interval_seconds.*invalid/);
    expect(jobsRepo.listActive()).toHaveLength(0);
  });

  it.each(["scanIntervalSeconds", "activeWakeIntervalSeconds"])("POST /register preserves accepted optional %s values", async (field) => {
    for (const value of [1.5, 0, -1, "1.5", "0", "", null, undefined]) {
      const response = await app.request("/api/watchdog/register", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...validRegisterBody, [field]: value }),
      });
      expect(response.status, `${field}=${String(value)}`).toBe(201);
      expect((await response.json())[field]).toBe(value == null ? null : value === "" ? "" : Number(value));
    }
  });

  it("POST /register does not impose a new active-wake cadence check", async () => {
    const response = await app.request("/api/watchdog/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, activeWakeIntervalSeconds: "invalid" }),
    });
    expect(response.status).toBe(201);
    expect((await response.json()).activeWakeIntervalSeconds).toBe("invalid");
  });

  it("POST /register returns 201 + persists job + emits watchdog.job_registered", async () => {
    const captured: Array<{ type: string }> = [];
    bus.subscribe((e) => captured.push(e));
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validRegisterBody),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { jobId: string; policy: string; state: string };
    expect(body.jobId).toMatch(/^[0-9A-Z]{26}$/);
    expect(body.policy).toBe("periodic-reminder");
    expect(body.state).toBe("active");
    expect(captured.some((e) => e.type === "watchdog.job_registered")).toBe(true);
  });

  // PL-004 Phase D: registration-rejection for workflow-keepalive REPLACED
  // with positive registration-accept.
  it("POST /register accepts workflow-keepalive (Phase D enum extension)", async () => {
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, policy: "workflow-keepalive" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { policy: string; state: string };
    expect(body.policy).toBe("workflow-keepalive");
    expect(body.state).toBe("active");
  });

  it("POST /register rejects unknown policy with 400 + policy_unknown", async () => {
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, policy: "totally-bogus" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("policy_unknown");
  });

  it("POST /register rejects missing required field with 400", async () => {
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ policy: "periodic-reminder" }),
    });
    expect(res.status).toBe(400);
  });

  it.each([
    ["malformed YAML", "message: [unterminated", "invalid YAML"],
    ["non-string message", "message: 42\n", "message"],
    ["non-mapping context", "context: nope\n", "context"],
    ["non-string target", "target: 42\nmessage: ping\n", "target"],
  ])("POST /register rejects %s before storing a job", async (_case, specYaml, messagePart) => {
    const res = await app.request("/api/watchdog/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validRegisterBody, specYaml }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("spec_invalid");
    expect(body.message).toContain(messagePart);
    expect(jobsRepo.listAll()).toHaveLength(0);
  });

  it("GET /list lists all jobs", async () => {
    jobsRepo.register({ ...validRegisterBody, targetSession: "a@rig" });
    jobsRepo.register({ ...validRegisterBody, targetSession: "b@rig" });
    const res = await app.request("/api/watchdog/list");
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ targetSession: string }>;
    expect(list).toHaveLength(2);
  });

  it("GET /:job_id returns job by id", async () => {
    const job = jobsRepo.register(validRegisterBody);
    const res = await app.request(`/api/watchdog/${job.jobId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobId: string };
    expect(body.jobId).toBe(job.jobId);
  });

  it("GET /:job_id returns 404 for unknown id", async () => {
    const res = await app.request("/api/watchdog/unknown-id");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("job_not_found");
  });

  it("GET /:job_id/status returns job + recent history", async () => {
    const job = jobsRepo.register(validRegisterBody);
    log.record({
      jobId: job.jobId,
      evaluatedAt: "2026-05-03T07:00:00.000Z",
      outcome: "sent",
      deliveryTargetSession: "alice@rig",
      deliveryStatus: "ok",
      deliveryMessage: "ping",
    });
    const res = await app.request(`/api/watchdog/${job.jobId}/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { job: { jobId: string }; recentHistory: Array<{ outcome: string }> };
    expect(body.job.jobId).toBe(job.jobId);
    expect(body.recentHistory).toHaveLength(1);
    expect(body.recentHistory[0]?.outcome).toBe("sent");
  });

  it("GET /:job_id/status carries the job's quiet count: zero before any quiet decision, then the engine's count", async () => {
    const engine = new WatchdogPolicyEngine({
      jobsRepo, historyLog: log, eventBus: bus, deliver: async () => ({ status: "ok" as const }),
      now: () => new Date("2026-11-21T00:00:00.000Z"),
      additionalPolicies: [{ name: "parked-owner-consumer", evaluate: async () => ({ action: "skip" as const, reason: "not_due" }) }],
    } as never);
    const withEngine = buildApp({ eventBus: bus, jobsRepo, historyLog: log, policyEngine: engine });
    const job = jobsRepo.register({ ...validRegisterBody, policy: "parked-owner-consumer", specYaml: "policy: parked-owner-consumer\ntarget: alice@rig\n" });
    const read = async () => (await (await withEngine.request(`/api/watchdog/${job.jobId}/status`)).json()) as {
      quiet?: unknown; recentHistory: unknown[];
    };
    expect((await read()).quiet).toEqual({ since: "2026-11-21T00:00:00.000Z", total: 0, byReason: {}, lastReason: null });
    await engine.evaluate(job);
    await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
    const body = await read();
    expect(body.quiet).toEqual({ since: "2026-11-21T00:00:00.000Z", total: 2, byReason: { not_due: 2 }, lastReason: "not_due" });
    expect(body.recentHistory).toEqual([]);
    // Without an engine nothing is counted, and the response says so by leaving the field out.
    const without = (await (await app.request(`/api/watchdog/${job.jobId}/status`)).json()) as Record<string, unknown>;
    expect(without).not.toHaveProperty("quiet");
  });

  it("POST /:job_id/stop stops job + emits watchdog.job_stopped", async () => {
    const captured: Array<{ type: string }> = [];
    bus.subscribe((e) => captured.push(e));
    const job = jobsRepo.register(validRegisterBody);
    const res = await app.request(`/api/watchdog/${job.jobId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "tester stopped" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { state: string };
    expect(body.state).toBe("stopped");
    expect(captured.some((e) => e.type === "watchdog.job_stopped")).toBe(true);
  });

  it("POST /:job_id/stop on terminal job returns 409 + job_terminal", async () => {
    const job = jobsRepo.register(validRegisterBody);
    jobsRepo.markTerminal(job.jobId, "done");
    const res = await app.request(`/api/watchdog/${job.jobId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("job_terminal");
  });

  it("R1 SSE pattern: GET /api/watchdog/sse returns 200 + content-type text/event-stream", async () => {
    const res = await app.request("/api/watchdog/sse");
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally {
      await res.body?.cancel();
    }
  });

  it("R1 SSE pattern: GET /api/watchdog/watch returns 200 + content-type text/event-stream", async () => {
    const res = await app.request("/api/watchdog/watch");
    try {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type") ?? "").toContain("text/event-stream");
    } finally {
      await res.body?.cancel();
    }
  });

  it("R1 SSE pattern: GET /api/watchdog/sse does NOT return job_not_found (route-order regression guard)", async () => {
    const res = await app.request("/api/watchdog/sse");
    try {
      expect(res.status).not.toBe(404);
      expect(res.headers.get("content-type") ?? "").not.toContain("application/json");
    } finally {
      await res.body?.cancel();
    }
  });
});

describe("GET /api/watchdog/list filters and pages in the repository", () => {
  let db: Database.Database;
  let jobsRepo: WatchdogJobsRepository;
  let invalidSpec: ReturnType<typeof vi.fn>;
  let app: Hono;
  let clock: number;

  const register = (targetSession: string, registeredBySession = "ops@kernel") => jobsRepo.register({
    policy: "periodic-reminder",
    specYaml: `policy: periodic-reminder\ntarget: ${targetSession}\ninterval_seconds: 60\ncontext:\n  target:\n    session: ${targetSession}\n  message: ping\n`,
    targetSession,
    intervalSeconds: 60,
    registeredBySession,
  });
  const get = async (query: string) => {
    const res = await app.request(`/api/watchdog/list${query}`);
    return { status: res.status, text: await res.clone().text(), body: (await res.json()) as Record<string, unknown> };
  };
  const pageOf = (body: Record<string, unknown>) => body as { jobs: Array<{ jobId: string; state: string; targetSession: string }>; nextAfter: string | null };

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
    clock = Date.parse("2026-12-01T00:00:00.000Z");
    jobsRepo = new WatchdogJobsRepository(db, () => new Date(clock));
    invalidSpec = vi.fn(() => undefined);
    app = buildApp({ eventBus: new EventBus(db), jobsRepo, historyLog: new WatchdogHistoryLog(db),
      policyEngine: { invalidSpec } as unknown as WatchdogPolicyEngine });
  });

  afterEach(() => db.close());

  it("scopes by target OR registrant rig before decoration and pagination, with literal names", async () => {
    const incoming = register("worker@alpha_1", "ops@outside");
    clock++;
    const outgoing = register("worker@outside", "ops@alpha_1");
    register("worker@alphaX1");
    register("worker@alpha_1-more");
    register("worker@ALPHA_1");
    const first = pageOf((await get("?rig=alpha_1&state=active&limit=1")).body);
    expect(first.jobs.map((j) => j.jobId)).toEqual([incoming.jobId]);
    expect(first.nextAfter).toBe(incoming.jobId);
    const second = pageOf((await get(`?rig=alpha_1&state=active&limit=1&after=${first.nextAfter}`)).body);
    expect(second.jobs.map((j) => j.jobId)).toEqual([outgoing.jobId]);
    expect(second.nextAfter).toBeNull();
    expect(invalidSpec).toHaveBeenCalledTimes(2);
    const combined = pageOf((await get("?rig=alpha_1&target=worker%40outside&policy=periodic-reminder")).body);
    expect(combined.jobs.map((j) => j.jobId)).toEqual([outgoing.jobId]);
    const rigOnly = pageOf((await get("?rig=alpha_1")).body);
    expect(rigOnly.jobs.map((j) => j.jobId)).toEqual([incoming.jobId, outgoing.jobId]);
  });

  /** A long-lived daemon's table: mostly stopped history, some terminal jobs, a few active ones, over several targets.
   *  Every third job shares its registration time with the one before it. */
  const retain = () => {
    const targets = ["alpha@rig", "beta@rig", "gamma@rig", "delta@rig"];
    for (let i = 0; i < 1_200; i++) {
      if (i % 3 !== 2) clock += 1_000;
      const job = register(targets[i % targets.length]!);
      if (i % 40 === 0) continue;
      if (i % 25 === 0) jobsRepo.markTerminal(job.jobId, "target_gone");
      else jobsRepo.stop(job.jobId);
    }
    return jobsRepo.listAll();
  };

  it("with no query, still returns every job as an array, decorated", async () => {
    const all = retain();
    const { status, body } = await get("");
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect((body as unknown as unknown[]).length).toBe(all.length);
    expect(invalidSpec).toHaveBeenCalledTimes(all.length);
  });

  it("?state=active reads and decorates only the active jobs, not the retained history", async () => {
    const all = retain();
    const active = all.filter((j) => j.state === "active");
    expect(active.length).toBe(30);
    const listAll = vi.spyOn(jobsRepo, "listAll");
    invalidSpec.mockClear();

    const { status, body, text } = await get("?state=active");
    expect(status).toBe(200);
    const page = pageOf(body);
    expect(page.jobs.map((j) => j.jobId)).toEqual(active.map((j) => j.jobId));
    expect(page.nextAfter).toBeNull();
    expect(listAll).not.toHaveBeenCalled();
    expect(invalidSpec).toHaveBeenCalledTimes(active.length);
    const unfiltered = await get("");
    expect(text.length * 20).toBeLessThan(unfiltered.text.length);
  });

  it("filters exact policy names before decorating, and combines policy with state, target and pagination", async () => {
    const artifact = jobsRepo.register({
      policy: "artifact-pool-ready",
      specYaml: "policy: artifact-pool-ready\ntarget: alpha@rig\ncontext:\n  pools:\n    - path: /tmp/pool\n",
      targetSession: "alpha@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    clock += 1_000;
    const first = register("alpha@rig");
    register("beta@rig");
    jobsRepo.stop(register("alpha@rig").jobId);
    clock += 1_000;
    const second = register("alpha@rig");

    expect(await get("?policy=artifact-pool-ready")).toMatchObject({
      status: 200, body: { jobs: [artifact], nextAfter: null },
    });
    expect(invalidSpec).toHaveBeenCalledExactlyOnceWith(artifact);
    invalidSpec.mockClear();
    expect(await get("?policy=artifact-pool")).toMatchObject({
      status: 200, body: { jobs: [], nextAfter: null },
    });
    expect(invalidSpec).not.toHaveBeenCalled();

    const query = "?policy=periodic-reminder&state=active&target=alpha%40rig&limit=1";
    const page = await get(query);
    expect(page.status).toBe(200);
    expect(page.body).toEqual({ jobs: [first], nextAfter: first.jobId });
    expect(invalidSpec).toHaveBeenCalledExactlyOnceWith(first);
    invalidSpec.mockClear();
    const next = await get(`${query}&after=${pageOf(page.body).nextAfter}`);
    expect(next.status).toBe(200);
    expect(next.body).toEqual({ jobs: [second], nextAfter: null });
    expect(invalidSpec).toHaveBeenCalledExactlyOnceWith(second);
  });

  it("a state and target with a limit pages through every match exactly once, in registration then id order", async () => {
    const all = retain();
    const expected = all.filter((j) => j.state === "stopped" && j.targetSession === "beta@rig").map((j) => j.jobId);
    expect(expected.length).toBeGreaterThan(200);
    const seen: string[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      invalidSpec.mockClear();
      const { status, body } = await get(`?state=stopped&target=beta%40rig&limit=25${after ? `&after=${after}` : ""}`);
      expect(status).toBe(200);
      const page = pageOf(body);
      expect(page.jobs.length).toBeLessThanOrEqual(25);
      expect(invalidSpec).toHaveBeenCalledTimes(page.jobs.length);
      expect(page.jobs.every((j) => j.state === "stopped" && j.targetSession === "beta@rig")).toBe(true);
      seen.push(...page.jobs.map((j) => j.jobId));
      after = page.nextAfter;
      if (after !== null) expect(after).toBe(page.jobs.at(-1)!.jobId);
      pages++;
    } while (after !== null && pages < 100);
    expect(seen).toEqual(expected);
    expect(pages).toBe(Math.ceil(expected.length / 25));
  });

  it("jobs registered at the same instant are ordered by id, and a page boundary between them loses or repeats none", async () => {
    const ids = Array.from({ length: 7 }, () => register("alpha@rig").jobId);
    const byId = [...ids].sort();
    const seen: string[] = [];
    let after: string | null = null;
    do {
      const page = pageOf((await get(`?limit=2${after ? `&after=${after}` : ""}`)).body);
      seen.push(...page.jobs.map((j) => j.jobId));
      after = page.nextAfter;
    } while (after !== null);
    expect(seen).toEqual(byId);
  });

  it("several states may be given repeated or comma-separated", async () => {
    retain();
    const repeated = pageOf((await get("?state=active&state=terminal")).body).jobs.map((j) => j.jobId);
    const commas = pageOf((await get("?state=active,terminal")).body).jobs.map((j) => j.jobId);
    expect(repeated.length).toBeGreaterThan(30);
    expect(commas).toEqual(repeated);
  });

  it("a limit that matches exactly the remaining jobs ends with a null nextAfter, not an empty page", async () => {
    for (let i = 0; i < 4; i++) { clock += 1_000; register("alpha@rig"); }
    const first = pageOf((await get("?limit=2")).body);
    expect(first.jobs).toHaveLength(2);
    expect(first.nextAfter).toBe(first.jobs[1]!.jobId);
    const second = pageOf((await get(`?limit=2&after=${first.nextAfter}`)).body);
    expect(second.jobs).toHaveLength(2);
    expect(second.nextAfter).toBeNull();
  });

  it.each([
    ["?state=bogus", "state_invalid", /state must be one of active, stopped or terminal/],
    ["?state=active,paused", "state_invalid", /state must be one of/],
    ["?limit=0", "limit_invalid", /limit must be a whole number from 1 to 1000/],
    ["?limit=1001", "limit_invalid", /limit must be a whole number/],
    ["?limit=2.5", "limit_invalid", /limit must be a whole number/],
    ["?limit=abc", "limit_invalid", /limit must be a whole number/],
  ])("%s is refused with 400, a code and the reason, like the route's other refusals", async (query, code, reason) => {
    const { status, body } = await get(query);
    expect(status).toBe(400);
    expect(body.error).toBe(code);
    expect(String(body.message)).toMatch(reason);
  });

  it.each(["?state=", "?state=,", "?state=%20,%20"])("%s is a page of every job: an empty state selection filters no state", async (query) => {
    const kept = register("alpha@rig");
    clock += 1_000;
    jobsRepo.stop(register("alpha@rig").jobId);
    clock += 1_000;
    jobsRepo.markTerminal(register("beta@rig").jobId, "target_gone");
    const { status, body } = await get(query);
    expect(status).toBe(200);
    const page = pageOf(body);
    expect(page.jobs.map((j) => j.state).sort()).toEqual(["active", "stopped", "terminal"]);
    expect(page.jobs[0]!.jobId).toBe(kept.jobId);
    expect(page.nextAfter).toBeNull();
  });

  it("an empty state selection with a target is that target's page in every state", async () => {
    jobsRepo.stop(register("alpha@rig").jobId);
    clock += 1_000;
    register("alpha@rig");
    clock += 1_000;
    register("beta@rig");
    const page = pageOf((await get("?state=,&target=alpha%40rig")).body);
    expect(page.jobs.map((j) => [j.targetSession, j.state])).toEqual([["alpha@rig", "stopped"], ["alpha@rig", "active"]]);
    expect(page.nextAfter).toBeNull();
  });

  it("an after that names no job is a 404 job_not_found", async () => {
    register("alpha@rig");
    const { status, body } = await get("?limit=10&after=01NOSUCHJOB");
    expect(status).toBe(404);
    expect(body.error).toBe("job_not_found");
  });
});
