// `rig watchdog pause` / `resume` (#5132): keep a job and leave it out for a while, with no catch-up when it comes back.
// Real jobs, history, queue, engine and scheduler on a full test DB; the routes are the ones the CLI calls.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { watchdogPauseSchema } from "../src/db/migrations/239_watchdog_pause.js";
import { contextUsageWatchdogSchema } from "../src/db/migrations/074_context_usage_watchdog.js";
import { contextUsageWatchdogGenerationSchema } from "../src/db/migrations/075_context_usage_watchdog_generation.js";
import { contextUsageWatchdogUnitsSchema } from "../src/db/migrations/124_context_usage_watchdog_units.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RIG_DOWN_STOP_REASON } from "../src/domain/declared-watchdogs.js";
import { nextDueAt, projectedNextFire } from "../src/domain/watchdog-due.js";
import { WatchdogHistoryLog } from "../src/domain/watchdog-history-log.js";
import { WatchdogJobsRepository, type WatchdogJob } from "../src/domain/watchdog-jobs-repository.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogScheduler, isDue } from "../src/domain/watchdog-scheduler.js";
import { watchdogRoutes } from "../src/routes/watchdog.js";
import type { PersistedEvent } from "../src/domain/types.js";

const OWNER = "worker@team";
const spec = (target: string) => `policy: periodic-reminder\ntarget:\n  session: ${target}\nmessage: check the build\n`;
const HOUR = 3600_000;

describe("watchdog pause and resume", () => {
  let db: Database.Database;
  let bus: EventBus;
  let jobs: WatchdogJobsRepository;
  let history: WatchdogHistoryLog;
  let queue: QueueRepository;
  let app: Hono;
  let events: PersistedEvent[];

  beforeEach(() => {
    db = createFullTestDb();
    db.exec(watchdogHistorySchema.sql);
    migrate(db, [contextUsageWatchdogSchema, contextUsageWatchdogGenerationSchema, contextUsageWatchdogUnitsSchema]);
    bus = new EventBus(db);
    events = [];
    bus.subscribe((e) => events.push(e));
    jobs = new WatchdogJobsRepository(db);
    history = new WatchdogHistoryLog(db);
    queue = new QueueRepository(db, bus);
    queue.attachWatchdogJobsRepository(jobs);
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("eventBus" as never, bus);
      c.set("watchdogJobsRepo" as never, jobs);
      c.set("watchdogHistoryLog" as never, history);
      c.set("db" as never, db);
      await next();
    });
    app.route("/api/watchdog", watchdogRoutes());
  });
  afterEach(() => db.close());

  function register(over: Partial<Parameters<WatchdogJobsRepository["register"]>[0]> = {}): WatchdogJob {
    const targetSession = over.targetSession ?? OWNER;
    return jobs.register({
      policy: "periodic-reminder", specYaml: spec(targetSession), targetSession,
      intervalSeconds: 3600, registeredBySession: "ops@kernel", ...over,
    });
  }
  async function post(path: string, body: Record<string, unknown> = {}) {
    const res = await app.request(`/api/watchdog/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: Record<string, any>;
    try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    return { status: res.status, body: parsed };
  }
  const eventsOf = (type: string) => events.filter((e) => e.type === type);
  const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
  const agoIso = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

  describe("an existing database", () => {
    it("reads every job as not paused after the migration, with the same schedule", () => {
      const old = createDb();
      migrate(old, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
      const before = new WatchdogJobsRepository(old);
      const job = before.register({ policy: "periodic-reminder", specYaml: spec(OWNER), targetSession: OWNER,
        intervalSeconds: 60, registeredBySession: "ops@kernel" });
      before.recordEvaluation(job.jobId, "2026-01-01T00:00:00.000Z", false);
      const dueBefore = [Date.parse("2026-01-01T00:00:59.000Z"), Date.parse("2026-01-01T00:01:00.000Z")]
        .map((ms) => isDue(before.getByIdOrThrow(job.jobId), ms));
      expect(before.resumeDuePauses(new Date())).toEqual([]);

      migrate(old, [watchdogPauseSchema]);
      const after = new WatchdogJobsRepository(old);
      const read = after.getByIdOrThrow(job.jobId);
      expect(read).toMatchObject({ pausedAt: null, pausedUntil: null, pauseReason: null,
        lastEvaluationAt: "2026-01-01T00:00:00.000Z", intervalSeconds: 60, state: "active" });
      expect([Date.parse("2026-01-01T00:00:59.000Z"), Date.parse("2026-01-01T00:01:00.000Z")]
        .map((ms) => isDue(read, ms))).toEqual(dueBefore);
      old.close();
    });
  });

  describe("pausing one job", () => {
    it("with no end: keeps the job, answers with no next fire, and says how to resume", async () => {
      const job = register();
      jobs.recordEvaluation(job.jobId, agoIso(30), true);
      history.record({ jobId: job.jobId, evaluatedAt: agoIso(30), outcome: "sent", deliveryStatus: "ok" } as never);
      const before = jobs.getByIdOrThrow(job.jobId);
      const historyBefore = history.listForJob(job.jobId, 50);

      const res = await post(`${job.jobId}/pause`, { reason: "team parked" });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ alreadyPaused: false, pausedUntil: null, nextDueAt: null });
      expect(res.body.effect).toContain(`rig watchdog resume ${job.jobId}`);
      expect(res.body.effect).toContain("not replayed");
      const after = jobs.getByIdOrThrow(job.jobId);
      expect(after).toMatchObject({ state: "active", pausedUntil: null, pauseReason: "team parked" });
      expect(after.pausedAt).not.toBeNull();
      expect(after).toEqual({ ...before, pausedAt: after.pausedAt, pauseReason: "team parked" });
      expect(history.listForJob(job.jobId, 50)).toEqual(historyBefore);
      expect(eventsOf("watchdog.job_paused")).toEqual([expect.objectContaining({ jobId: job.jobId, pausedUntil: null, reason: "team parked" })]);
    });

    it("until an ISO instant: stores it as UTC and projects the next fire one interval after it", async () => {
      const job = register();
      const until = new Date(Date.now() + 5 * HOUR);
      const res = await post(`${job.jobId}/pause`, { until: until.toISOString(), timezone: "America/New_York" });
      expect(res.status).toBe(200);
      expect(res.body.pausedUntil).toBe(until.toISOString());
      expect(res.body.nextDueAt).toBe(new Date(until.getTime() + 3600_000).toISOString());
    });

    it("until a time with an offset resolves to the same instant in UTC", async () => {
      const job = register();
      const res = await post(`${job.jobId}/pause`, { until: "2999-12-25T09:00:00-05:00", timezone: "America/New_York" });
      expect(res.status).toBe(200);
      expect(res.body.pausedUntil).toBe("2999-12-25T14:00:00.000Z");
      expect(res.body.nextDueAt).toBe("2999-12-25T15:00:00.000Z");
    });

    it("for a number of seconds", async () => {
      const job = register();
      const before = Date.now();
      const res = await post(`${job.jobId}/pause`, { forSeconds: 7200 });
      const after = Date.now();
      expect(res.status).toBe(200);
      const end = Date.parse(res.body.pausedUntil);
      expect(end).toBeGreaterThanOrEqual(before + 7_200_000);
      expect(end).toBeLessThanOrEqual(after + 7_200_000);
    });

    it("refuses a bad end time and stores nothing", async () => {
      const job = register();
      const cases: Array<[Record<string, unknown>, number, string]> = [
        [{ until: "2020-01-01T00:00:00Z" }, 400, "until_passed"],
        [{ until: "tomorrow" }, 400, "until_invalid"],
        [{ until: "2999-12-25T09:00" }, 400, "until_invalid"],
        [{ until: "2999-12-25T09:00:00Z", forSeconds: 60 }, 400, "until_invalid"],
        [{ forSeconds: -5 }, 400, "until_invalid"],
        [{ forSeconds: 9e15 }, 400, "until_invalid"],
        [{ nonsense: 1 }, 400, "field_unknown"],
      ];
      for (const [body, status, code] of cases) {
        const res = await post(`${job.jobId}/pause`, body);
        expect([res.status, res.body.error], JSON.stringify(body)).toEqual([status, code]);
      }
      expect(jobs.getByIdOrThrow(job.jobId)).toMatchObject({ pausedAt: null, pausedUntil: null });
      expect(eventsOf("watchdog.job_paused")).toHaveLength(0);
    });

    it("refuses a stopped job, a terminal job and an unknown one", async () => {
      const stopped = register();
      jobs.stop(stopped.jobId);
      const ended = register({ targetSession: "other@team", specYaml: spec("other@team") });
      jobs.markTerminal(ended.jobId, "done");
      expect(await post(`${stopped.jobId}/pause`)).toMatchObject({ status: 409, body: { error: "job_stopped" } });
      expect(await post(`${ended.jobId}/pause`)).toMatchObject({ status: 409, body: { error: "job_terminal" } });
      expect(await post("no-such-job/pause")).toMatchObject({ status: 404 });
    });

    it("pausing again replaces the end and note and keeps when the pause began", async () => {
      const job = register();
      await post(`${job.jobId}/pause`, { forSeconds: 600, reason: "first" });
      const first = jobs.getByIdOrThrow(job.jobId);
      const res = await post(`${job.jobId}/pause`, { forSeconds: 7200, reason: "second" });
      expect(res.status).toBe(200);
      expect(res.body.alreadyPaused).toBe(true);
      expect(res.body.effect).toMatch(/^It was already paused \(since /);
      const second = jobs.getByIdOrThrow(job.jobId);
      expect(second.pausedAt).toBe(first.pausedAt);
      expect(second.pauseReason).toBe("second");
      expect(Date.parse(second.pausedUntil!)).toBeGreaterThan(Date.parse(first.pausedUntil!));
    });
  });

  describe("resuming one job", () => {
    it("restarts the schedule from now: no fire at the resume, none replayed, record and history kept", async () => {
      const job = register();
      jobs.recordEvaluation(job.jobId, agoIso(10 * 3600), true);
      history.record({ jobId: job.jobId, evaluatedAt: agoIso(10 * 3600), outcome: "sent", deliveryStatus: "ok" } as never);
      const fired = jobs.getByIdOrThrow(job.jobId);
      const historyBefore = history.listForJob(job.jobId, 50);
      await post(`${job.jobId}/pause`);

      const before = Date.now();
      const res = await post(`${job.jobId}/resume`);
      const after = Date.now();

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ resumed: true, dueNow: false });
      const resumed = jobs.getByIdOrThrow(job.jobId);
      expect(resumed).toMatchObject({ pausedAt: null, pausedUntil: null, pauseReason: null, lastFireAt: fired.lastFireAt });
      const evaluated = Date.parse(resumed.lastEvaluationAt!);
      expect(evaluated).toBeGreaterThanOrEqual(before);
      expect(evaluated).toBeLessThanOrEqual(after);
      expect(res.body.nextDueAt).toBe(new Date(evaluated + 3600_000).toISOString());
      expect(isDue(resumed, evaluated)).toBe(false);
      expect(isDue(resumed, evaluated + 3600_000)).toBe(true);
      expect(history.listForJob(job.jobId, 50)).toEqual(historyBefore);
      expect(eventsOf("watchdog.job_resumed")).toEqual([expect.objectContaining({ jobId: job.jobId, trigger: "operator" })]);
    });

    it("on a job that isn't paused changes nothing and emits nothing", async () => {
      const job = register();
      jobs.recordEvaluation(job.jobId, agoIso(30), false);
      const before = jobs.getByIdOrThrow(job.jobId);
      const res = await post(`${job.jobId}/resume`);
      expect(res.status).toBe(200);
      expect(res.body.resumed).toBe(false);
      expect(res.body.effect).toContain("wasn't paused");
      expect(jobs.getByIdOrThrow(job.jobId)).toEqual(before);
      expect(eventsOf("watchdog.job_resumed")).toHaveLength(0);
    });

    it("refuses a stopped job: resume lifts a pause, it doesn't restart a job", async () => {
      const job = register();
      await post(`${job.jobId}/pause`);
      jobs.stop(job.jobId);
      expect(await post(`${job.jobId}/resume`)).toMatchObject({ status: 409, body: { error: "job_stopped" } });
    });
  });

  describe("what a paused job keeps", () => {
    it("a pause survives a stop by rig down and the start that resumes it", async () => {
      const job = register();
      await post(`${job.jobId}/pause`);
      jobs.stop(job.jobId, RIG_DOWN_STOP_REASON);
      expect(jobs.resumeStopped(job.jobId, RIG_DOWN_STOP_REASON)).toBe(true);
      expect(jobs.getByIdOrThrow(job.jobId)).toMatchObject({ state: "active" });
      expect(jobs.getByIdOrThrow(job.jobId).pausedAt).not.toBeNull();
    });

    it("keeps its queue attachment, and the waiting view says the wake won't come until it resumes", async () => {
      const job = register();
      const row = await queue.create({ sourceSession: "orch@team", destinationSession: OWNER, body: "work", nudge: false });
      queue.update({
        qitemId: row.qitemId, actorSession: OWNER, state: "blocked", blockedOn: "external:x",
        transitionNote: "continuation: check CI", wakeWatchdogId: job.jobId,
      } as never);
      await post(`${job.jobId}/pause`);
      expect(queue.getParkWakeStatus(row.qitemId)).toMatchObject({ ref: job.jobId, live: true });
      expect(queue.waitingView(row.qitemId)!.nextBackstop).toMatchObject({
        mechanism: expect.stringContaining("paused with no end"), dueAt: null });

      await post(`${job.jobId}/resume`);
      expect(queue.getParkWakeStatus(row.qitemId)).toMatchObject({ ref: job.jobId, live: true });
      const view = queue.waitingView(row.qitemId)!.nextBackstop;
      expect(view.mechanism).toBe(`watchdog:${job.jobId}`);
      expect(Math.abs(Date.parse(view.dueAt!) - (Date.now() + HOUR))).toBeLessThan(5000);
    });

    it("an update keeps it paused and says the new interval applies from the resume", async () => {
      const job = register();
      const until = "2999-12-25T14:00:00.000Z";
      await post(`${job.jobId}/pause`, { until, timezone: "UTC" });
      const res = await post(`${job.jobId}/update`, { intervalSeconds: 900 });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ dueNow: false, nextDueAt: "2999-12-25T14:15:00.000Z" });
      expect(res.body.intervalEffect).toMatch(/paused/);
      expect(jobs.getByIdOrThrow(job.jobId).pausedAt).not.toBeNull();
    });

    it("status shows the pause only for a paused job", async () => {
      const job = register();
      expect((await app.request(`/api/watchdog/${job.jobId}/status`).then((r) => r.json())).pause).toBeUndefined();
      await post(`${job.jobId}/pause`, { reason: "parked" });
      const status = await app.request(`/api/watchdog/${job.jobId}/status`).then((r) => r.json());
      expect(status.pause).toMatchObject({ reason: "parked", pausedUntil: null, nextDueAt: null });
      expect(status.job.pausedAt).toBe(status.pause.pausedAt);
    });
  });

  describe("the scheduler", () => {
    function scheduler(now: () => Date, delivered: string[], onPauseEnded?: (job: WatchdogJob) => void) {
      const engine = new WatchdogPolicyEngine({
        jobsRepo: jobs, historyLog: history, eventBus: bus,
        deliver: async (req) => { delivered.push(req.targetSession); return { status: "ok" }; },
      });
      return new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, now, onPauseEnded });
    }

    it("doesn't evaluate a paused job, however overdue", async () => {
      const job = register();
      const delivered: string[] = [];
      jobs.pause(job.jobId, new Date(Date.parse(job.registeredAt)).toISOString(), null, null);
      await scheduler(() => new Date(Date.parse(job.registeredAt) + 10 * HOUR), delivered).runTickNow();
      expect(delivered).toEqual([]);
      expect(history.countForJob(job.jobId)).toBe(0);
    });

    it("resumes at --until with no catch-up: 66 hours of an hourly reminder fire nothing, then one an interval later", async () => {
      const job = register();
      const t0 = Date.parse(job.registeredAt);
      jobs.recordEvaluation(job.jobId, new Date(t0).toISOString(), true);
      const until = t0 + 66 * HOUR;
      jobs.pause(job.jobId, new Date(t0 + 1000).toISOString(), new Date(until).toISOString(), null);
      const delivered: string[] = [];
      const ended: string[] = [];
      let clock = until - 1000;
      const s = scheduler(() => new Date(clock), delivered, (j) => ended.push(j.jobId));

      await s.runTickNow();
      expect(jobs.getByIdOrThrow(job.jobId).pausedAt).not.toBeNull();
      expect(delivered).toEqual([]);

      clock = until + 1000;
      await s.runTickNow();
      const resumed = jobs.getByIdOrThrow(job.jobId);
      expect(resumed).toMatchObject({ pausedAt: null, pausedUntil: null, lastEvaluationAt: new Date(clock).toISOString() });
      expect(delivered).toEqual([]);
      expect(ended).toEqual([job.jobId]);

      clock = until + 1000 + 3599_000;
      await s.runTickNow();
      expect(delivered).toEqual([]);
      clock = until + 1000 + 3600_000;
      await s.runTickNow();
      expect(delivered).toEqual([OWNER]);
      expect(ended).toHaveLength(1);
    });

    it("a daemon that was down past the end resumes the job from its first pass, without an immediate fire", async () => {
      const job = register();
      const t0 = Date.parse(job.registeredAt);
      jobs.recordEvaluation(job.jobId, new Date(t0).toISOString(), true);
      jobs.pause(job.jobId, new Date(t0).toISOString(), new Date(t0 + HOUR).toISOString(), null);
      const delivered: string[] = [];
      const late = t0 + 6 * HOUR;
      await scheduler(() => new Date(late), delivered).runTickNow();
      expect(delivered).toEqual([]);
      expect(jobs.getByIdOrThrow(job.jobId)).toMatchObject({ pausedAt: null, lastEvaluationAt: new Date(late).toISOString() });
    });

    it("honors an HTTP pause of a later due job while an earlier delivery is pending", async () => {
      const first = register({ targetSession: "first@team", specYaml: spec("first@team"), intervalSeconds: 60 });
      const paused = register({ targetSession: "paused@team", specYaml: spec("paused@team"), intervalSeconds: 60 });
      const active = register({ targetSession: "active@team", specYaml: spec("active@team"), intervalSeconds: 60 });
      const delivered: string[] = [];
      let release!: () => void;
      let started!: () => void;
      const deliveryStarted = new Promise<void>((resolve) => { started = resolve; });
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const engine = new WatchdogPolicyEngine({
        jobsRepo: jobs, historyLog: history, eventBus: bus,
        deliver: async (req) => {
          delivered.push(req.targetSession);
          if (req.targetSession === first.targetSession) { started(); await blocked; }
          return { status: "ok" };
        },
      });
      const s = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, now: () => new Date(Date.parse(active.registeredAt) + 60_000) });
      const tick = s.runTickNow();
      await deliveryStarted;
      try {
        expect((await post(`${paused.jobId}/pause`)).status).toBe(200);
      } finally {
        release();
        await tick;
      }
      expect(delivered).toEqual([first.targetSession, active.targetSession]);
      expect(history.countForJob(paused.jobId)).toBe(0);
      expect(jobs.getByIdOrThrow(paused.jobId).lastFireAt).toBeNull();
    });
  });

  describe("pausing by rig or by seat", () => {
    async function team() {
      const ids: Record<string, string> = {};
      ids.operator = register({ targetSession: "orch@team", specYaml: spec("orch@team") }).jobId;
      ids.declared = register({ targetSession: "worker@team", specYaml: spec("worker@team"), registeredBySession: "daemon@kernel",
        declared: { rigName: "team", rigId: "rig-1", declarationId: "usage-read" } }).jobId;
      ids.recovery = register({ policy: "context-usage-threshold", targetSession: "orch@team", thresholdTokens: 100000,
        specYaml: "policy: context-usage-threshold\ncontext:\n  threshold_tokens: 100000\n" }).jobId;
      ids.daemon = register({ targetSession: "orch@team", specYaml: spec("orch@team"), registeredBySession: "daemon@kernel" }).jobId;
      const parked = await queue.create({ sourceSession: "lead@team", destinationSession: "orch@team", body: "work", nudge: false });
      queue.update({ qitemId: parked.qitemId, actorSession: "orch@team", state: "blocked", blockedOn: "external:x",
        transitionNote: "continuation: later", wakeAfterSeconds: 60 } as never);
      ids.timer = queue.getParkWakeStatus(parked.qitemId)!.ref;
      ids.attached = register({ targetSession: "orch@team", specYaml: spec("orch@team") }).jobId;
      const blockedRow = await queue.create({ sourceSession: "lead@team", destinationSession: "orch@team", body: "more", nudge: false });
      queue.update({ qitemId: blockedRow.qitemId, actorSession: "orch@team", state: "blocked", blockedOn: "external:y",
        transitionNote: "continuation: check", wakeWatchdogId: ids.attached } as never);
      ids.already = register({ targetSession: "worker@team", specYaml: spec("worker@team") }).jobId;
      jobs.pause(ids.already, new Date().toISOString(), null, null);
      ids.elsewhere = register({ targetSession: "x@other-team", specYaml: spec("x@other-team") }).jobId;
      ids.retargeted = register({ targetSession: "orch@team", specYaml: spec("y@other-team") }).jobId;
      return ids;
    }

    it("--rig pauses plain reminders and lists every job it left running, with the reason", async () => {
      const ids = await team();
      const res = await post("pause", { rig: "team", forSeconds: 7200 });
      expect(res.status).toBe(200);
      expect(res.body.paused.map((p: { jobId: string }) => p.jobId).sort()).toEqual([ids.operator, ids.declared].sort());
      const skipped = Object.fromEntries(res.body.skipped.map((s: { jobId: string; reason: string }) => [s.jobId, s.reason]));
      expect(Object.keys(skipped).sort()).toEqual([ids.recovery, ids.daemon, ids.timer, ids.attached, ids.already].sort());
      expect(skipped[ids.recovery]).toContain("recovery");
      expect(skipped[ids.daemon]).toContain("daemon-managed");
      expect(skipped[ids.timer]).toContain("queue park timer");
      expect(skipped[ids.attached]).toContain("the wake of blocked row");
      expect(skipped[ids.already]).toContain("already paused");
      expect(res.body.matched).toBe(7);
      expect(res.body.paused[0].nextDueAt).toEqual(expect.any(String));
      // Left alone: untouched, and the other team's jobs weren't looked at.
      for (const id of [ids.recovery, ids.daemon, ids.timer, ids.attached]) expect(jobs.getByIdOrThrow(id).pausedAt).toBeNull();
      expect(jobs.getByIdOrThrow(ids.elsewhere).pausedAt).toBeNull();
      expect(jobs.getByIdOrThrow(ids.retargeted).pausedAt).toBeNull();
      expect(eventsOf("watchdog.job_paused")).toHaveLength(2);
    });

    it("--session matches exactly that seat", async () => {
      const ids = await team();
      const res = await post("pause", { session: "worker@team" });
      expect(res.body.paused.map((p: { jobId: string }) => p.jobId)).toEqual([ids.declared]);
      expect(res.body.skipped.map((s: { jobId: string }) => s.jobId)).toEqual([ids.already]);
    });

    it("says nothing matched when no job wakes the rig", async () => {
      await team();
      const res = await post("pause", { rig: "nowhere" });
      expect(res.body).toMatchObject({ matched: 0, paused: [], skipped: [] });
    });

    it("resume --rig lifts only what --rig would pause, and lists a job paused by its id as still paused", async () => {
      const ids = await team();
      await post("pause", { rig: "team" });
      await post(`${ids.recovery}/pause`);
      const res = await post("resume", { rig: "team" });
      expect(res.status).toBe(200);
      expect(res.body.resumed.map((r: { jobId: string }) => r.jobId).sort())
        .toEqual([ids.operator, ids.declared, ids.already].sort());
      expect(res.body.resumed.every((r: { nextDueAt: string | null }) => typeof r.nextDueAt === "string")).toBe(true);
      expect(res.body.stillPaused).toEqual([expect.objectContaining({ jobId: ids.recovery, policy: "context-usage-threshold" })]);
      expect(res.body.stillPaused[0].reason).toContain(`rig watchdog resume ${ids.recovery}`);
      expect(jobs.listActive().filter((j) => j.pausedAt !== null).map((j) => j.jobId)).toEqual([ids.recovery]);
      expect(eventsOf("watchdog.job_resumed")).toHaveLength(3);
      // By id lifts it.
      expect((await post(`${ids.recovery}/resume`)).body.resumed).toBe(true);
    });

    it("pausing a recovery job by id is allowed, and the effect line says what the job does", async () => {
      const ids = await team();
      const res = await post(`${ids.recovery}/pause`);
      expect(res.status).toBe(200);
      expect(res.body.role).toContain("recovery job");
      expect(res.body.effect).toContain("context-usage-threshold");
      expect(res.body.effect).toContain("recovery job");
      const plain = await post(`${ids.operator}/pause`);
      expect(plain.body.role).toBe("sends a periodic reminder to orch@team");
    });

    it("needs exactly one of rig and session", async () => {
      expect(await post("pause", { rig: "team", session: "a@team" })).toMatchObject({ status: 400, body: { error: "selector_invalid" } });
      expect(await post("pause", {})).toMatchObject({ status: 400, body: { error: "selector_invalid" } });
      expect(await post("resume", {})).toMatchObject({ status: 400, body: { error: "selector_invalid" } });
    });
  });

  describe("review follow-ups (#5280)", () => {
    async function raw(path: string, body: string) {
      const res = await app.request(`/api/watchdog/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      return { status: res.status, body: await res.json() as Record<string, any> };
    }

    it("a malformed non-empty body is a 400 field_unknown on both pause routes and changes nothing", async () => {
      const job = register();
      const before = jobs.getByIdOrThrow(job.jobId);
      const byId = await raw(`${job.jobId}/pause`, '{"forSeconds": 3600');
      expect(byId).toMatchObject({ status: 400, body: { error: "field_unknown" } });
      expect(byId.body.message).toMatch(/malformed JSON/);
      const bySelector = await raw("pause", "{rig:");
      expect(bySelector).toMatchObject({ status: 400, body: { error: "field_unknown" } });
      const resume = await raw("resume", "nope");
      expect(resume).toMatchObject({ status: 400, body: { error: "field_unknown" } });
      expect(jobs.getByIdOrThrow(job.jobId)).toEqual(before);
      expect(eventsOf("watchdog.job_paused")).toEqual([]);
    });

    it("an empty body is {}: a by-id pause has no end, and a selector pause asks for a selector", async () => {
      const job = register();
      const byId = await raw(`${job.jobId}/pause`, "");
      expect(byId).toMatchObject({ status: 200, body: { pausedUntil: null } });
      expect(jobs.getByIdOrThrow(job.jobId).pausedAt).not.toBeNull();
      expect(await raw("pause", "")).toMatchObject({ status: 400, body: { error: "selector_invalid" } });
    });

    it("a job paused and resumed while an earlier delivery is pending isn't fired by that pass", async () => {
      const first = register({ targetSession: "first@team", specYaml: spec("first@team"), intervalSeconds: 60 });
      const bounced = register({ targetSession: "bounced@team", specYaml: spec("bounced@team"), intervalSeconds: 60 });
      const delivered: string[] = [];
      const engine = new WatchdogPolicyEngine({
        jobsRepo: jobs, historyLog: history, eventBus: bus,
        deliver: async (req) => {
          delivered.push(req.targetSession);
          // While the first job's delivery is under way, the second is paused and resumed. Done here, synchronously,
          // so it lands before the pass reaches the second job; the resume is a second after the second job's
          // registration, so its new boundary is after the pass's due time.
          if (req.targetSession === first.targetSession) {
            const resumedAt = new Date(Date.parse(bounced.registeredAt) + 1000).toISOString();
            jobs.pause(bounced.jobId, resumedAt, null, null);
            expect(jobs.resume(bounced.jobId, resumedAt)).toBe(true);
          }
          return { status: "ok" };
        },
      });
      const s = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, now: () => new Date(Date.parse(bounced.registeredAt) + 60_000) });
      await s.runTickNow();
      expect(delivered).toEqual([first.targetSession]);
      expect(history.countForJob(bounced.jobId)).toBe(0);
    });

    it("a send's final recheck refuses a paused job", () => {
      const job = register();
      const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, eventBus: bus, deliver: async () => ({ status: "ok" }) });
      const dispatch = (engine as unknown as { dispatchTarget(j: WatchdogJob, s: string): string | null }).dispatchTarget.bind(engine);
      expect(dispatch(job, OWNER)).toBe(OWNER);
      jobs.pause(job.jobId, new Date().toISOString(), null, null);
      expect(dispatch(job, OWNER)).toBeNull();
    });

    it("a wake-now marker set during the pause wakes the owner once on resume, not a catch-up", async () => {
      const job = register();
      jobs.recordEvaluation(job.jobId, agoIso(10), true);
      jobs.pause(job.jobId, new Date().toISOString(), null, null);
      db.prepare("UPDATE watchdog_jobs SET last_evaluation_at = ? WHERE job_id = ?").run(new Date(0).toISOString(), job.jobId);
      const res = await post(`${job.jobId}/resume`);
      expect(res.body).toMatchObject({ resumed: true, dueNow: true, nextDueAt: null });
      expect(res.body.effect).toMatch(/wake was already marked/);
      const delivered: string[] = [];
      const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, eventBus: bus,
        deliver: async (req) => { delivered.push(req.targetSession); return { status: "ok" }; } });
      const s = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine });
      await s.runTickNow();
      expect(delivered).toEqual([OWNER]);
      await s.runTickNow();
      expect(delivered).toEqual([OWNER]);
    });
  });

  describe("review round two (#5280)", () => {
    it("--rig doesn't match a host-qualified recipient; --session does", async () => {
      const local = register({ targetSession: "w@team", specYaml: spec("w@team") });
      const remote = register({ targetSession: "w@team@other-host", specYaml: spec("w@team@other-host") });
      const byRig = await post("pause", { rig: "team" });
      expect(byRig.body.paused.map((p: { jobId: string }) => p.jobId)).toEqual([local.jobId]);
      expect(byRig.body.matched).toBe(1);
      expect(jobs.getByIdOrThrow(remote.jobId).pausedAt).toBeNull();
      const bySession = await post("pause", { session: "w@team@other-host" });
      expect(bySession.body.paused.map((p: { jobId: string }) => p.jobId)).toEqual([remote.jobId]);
    });

    it("resume --rig lifts a plain reminder that was paused by its id", async () => {
      const job = register({ targetSession: "w@team", specYaml: spec("w@team") });
      await post(`${job.jobId}/pause`);
      const res = await post("resume", { rig: "team" });
      expect(res.body.resumed.map((r: { jobId: string }) => r.jobId)).toEqual([job.jobId]);
      expect(res.body.stillPaused).toEqual([]);
    });

    it("a timed pause with a wake-now marker projects the resume pass, and says so", async () => {
      const job = register();
      jobs.recordEvaluation(job.jobId, agoIso(10), true);
      db.prepare("UPDATE watchdog_jobs SET last_evaluation_at = ? WHERE job_id = ?").run(new Date(0).toISOString(), job.jobId);
      const until = inHours(5);
      const res = await post(`${job.jobId}/pause`, { until, timezone: "UTC" });
      expect(res.body.nextDueAt).toBe(until);
      expect(res.body.effect).toMatch(/wake is already marked.*once at that resume/);
      const none = await post(`${job.jobId}/pause`);
      expect(none.body.nextDueAt).toBeNull();
      expect(none.body.effect).toMatch(/wakes its owner once/);
    });
  });

  describe("an unknown due time", () => {
    it("is not read as a marked wake or as due now, on resume or when nothing was paused", async () => {
      const job = register();
      db.prepare("UPDATE watchdog_jobs SET interval_seconds = ? WHERE job_id = ?").run(1e13, job.jobId);
      const idle = await post(`${job.jobId}/resume`);
      expect(idle.body).toMatchObject({ resumed: false, nextDueAt: null, dueNow: false });
      expect(idle.body.effect).toMatch(/too far ahead to show a date/);
      expect(idle.body.effect).not.toMatch(/due now/);
      jobs.pause(job.jobId, new Date().toISOString(), null, null);
      const res = await post(`${job.jobId}/resume`);
      expect(res.body).toMatchObject({ resumed: true, nextDueAt: null, dueNow: false });
      expect(res.body.effect).toMatch(/too far ahead to show a date/);
      expect(res.body.effect).not.toMatch(/marked/);
    });

    it("a timed pause whose next fire can't be a date says so, not 'next fires at null'", async () => {
      const job = register();
      db.prepare("UPDATE watchdog_jobs SET interval_seconds = ? WHERE job_id = ?").run(1e13, job.jobId);
      const res = await post(`${job.jobId}/pause`, { until: new Date(Date.now() + 3_600_000).toISOString() });
      expect(res.status).toBe(200);
      expect(res.body.effect).toMatch(/too far ahead to show a date/);
      expect(res.body.effect).not.toMatch(/null/);
    });
  });

  describe("resume of a job that wasn't paused", () => {
    it("says it is due now when it is overdue, not a past time", async () => {
      const job = register({ intervalSeconds: 60 });
      jobs.recordEvaluation(job.jobId, agoIso(600), true);
      const res = await post(`${job.jobId}/resume`);
      expect(res.body).toMatchObject({ resumed: false, dueNow: true });
      expect(res.body.effect).toMatch(/it is due now/);
      expect(res.body.effect).not.toMatch(/Next fire at/);
    });
  });

  describe("projectedNextFire", () => {
    const base = { policy: "periodic-reminder" as const, specYaml: spec(OWNER), registeredAt: "2026-01-01T00:00:00.000Z",
      intervalSeconds: 3600, scanIntervalSeconds: null, lastEvaluationAt: "2026-01-01T00:00:00.000Z" };
    it("is the schedule's own due time when not paused", () => {
      const now = Date.parse("2026-01-01T00:30:00.000Z");
      expect(projectedNextFire(base, now)).toEqual({ nextDueAt: new Date(nextDueAt(base)!).toISOString(), dueNow: false });
    });
    it("is never when paused with no end", () => {
      expect(projectedNextFire({ ...base, pausedAt: "2026-01-01T00:10:00.000Z", pausedUntil: null }, Date.now()))
        .toEqual({ nextDueAt: null, dueNow: false });
    });
    it("is one interval after the end, or after now when the end has passed", () => {
      const paused = { ...base, pausedAt: "2026-01-01T00:10:00.000Z", pausedUntil: "2026-01-02T00:00:00.000Z" };
      expect(projectedNextFire(paused, Date.parse("2026-01-01T12:00:00.000Z"))).toEqual({ nextDueAt: "2026-01-02T01:00:00.000Z", dueNow: false });
      expect(projectedNextFire(paused, Date.parse("2026-01-05T00:00:00.000Z"))).toEqual({ nextDueAt: "2026-01-05T01:00:00.000Z", dueNow: false });
    });
  });
});
