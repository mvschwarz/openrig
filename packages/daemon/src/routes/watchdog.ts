import { statSync } from "node:fs";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { isMap, parseDocument } from "yaml";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "../domain/event-bus.js";
import type { WatchdogHistoryLog } from "../domain/watchdog-history-log.js";
import {
  type WatchdogJob,
  type WatchdogJobState,
  type WatchdogJobsRepository,
  WATCHDOG_JOB_STATES,
  WatchdogJobsError,
} from "../domain/watchdog-jobs-repository.js";
import { parseWatchdogSpec, type WatchdogPolicyEngine } from "../domain/watchdog-policy-engine.js";
import { updateWatchdogJob } from "../domain/watchdog-job-update.js";
import { pauseBySelector, pauseWatchdogJob, resumeBySelector, resumeWatchdogJob } from "../domain/watchdog-pause.js";
import { projectedNextFire } from "../domain/watchdog-due.js";
import { requireSenderIdentity } from "./require-sender-identity.js";

/** The most jobs one page of GET /list returns. */
const WATCHDOG_LIST_PAGE_MAX = 1000;

/**
 * Watchdog HTTP routes (PL-004 Phase C). Backs `rig watchdog` CLI verb.
 *
 * Per Phase A R1 SSE route-order lesson: SSE/static routes mounted
 * BEFORE the bare-param /:job_id catchall so the literal `/sse` and
 * literal action paths win over the param route.
 *
 * Endpoints:
 *   POST /register          register a new watchdog job
 *   POST /pause             pause every plain reminder that wakes a rig's seats or one seat ({ rig } or { session })
 *   POST /resume            resume every paused job that wakes a rig's seats or one seat
 *   GET  /list              list all watchdog jobs (active + stopped + terminal)
 *   GET  /sse               SSE stream of watchdog.* events
 *   GET  /:job_id           show one job
 *   GET  /:job_id/status    job + recent history (compact summary) + quiet count since the daemon started
 *   POST /:job_id/stop      operator stop
 *   POST /:job_id/update    change an active job's interval, spec or message in place
 *   POST /:job_id/pause     pause a job (until a time, or with no end); the scheduler leaves it out until it resumes
 *   POST /:job_id/resume    lift a pause; the schedule restarts from now and missed runs are not replayed
 */
export function watchdogRoutes(): Hono {
  const app = new Hono();

  function getJobsRepo(c: { get: (key: string) => unknown }): WatchdogJobsRepository {
    return c.get("watchdogJobsRepo" as never) as WatchdogJobsRepository;
  }
  function getHistoryLog(c: { get: (key: string) => unknown }): WatchdogHistoryLog {
    return c.get("watchdogHistoryLog" as never) as WatchdogHistoryLog;
  }
  function getEventBus(c: { get: (key: string) => unknown }): EventBus {
    return c.get("eventBus" as never) as EventBus;
  }
  function getPolicyEngine(c: { get: (key: string) => unknown }): WatchdogPolicyEngine | undefined {
    return c.get("watchdogPolicyEngine" as never) as WatchdogPolicyEngine | undefined;
  }

  function getDb(c: { get: (key: string) => unknown }): Database.Database | undefined {
    return c.get("db" as never) as Database.Database | undefined;
  }

  function errorResponse(
    c: { json: (body: unknown, status?: number) => Response },
    err: unknown,
  ): Response {
    if (err instanceof WatchdogJobsError) {
      const status =
        err.code === "job_not_found" ? 404
        : err.code === "policy_unknown" ? 400
        : err.code === "policy_deferred_to_phase_d" ? 400
        : err.code === "interval_invalid" ? 400
        : err.code === "target_session_invalid" ? 400
        : err.code === "spec_invalid" ? 400
        : err.code === "context_usage_schema_missing" ? 400
        : err.code === "threshold_invalid" ? 400
        : err.code === "watched_file_unresolved" ? 400
        : err.code === "requires_job_not_found" ? 400
        : err.code === "job_terminal" ? 409
        : err.code === "job_stopped" ? 409
        : err.code === "nothing_to_update" ? 400
        : err.code === "field_not_updatable" ? 400
        : err.code === "interval_not_effective" ? 409
        : err.code === "policy_not_updatable" ? 409
        : err.code === "spec_not_updatable" ? 409
        : err.code === "target_not_updatable" ? 409
        : err.code === "until_invalid" ? 400
        : err.code === "until_passed" ? 400
        : err.code === "selector_invalid" ? 400
        : err.code === "field_unknown" ? 400
        : 500;
      return c.json(
        { error: err.code, message: err.message, ...(err.details ?? {}) },
        status as 200,
      );
    }
    const message = err instanceof Error ? err.message : "internal error";
    return c.json({ error: "internal_error", message }, 500);
  }

  app.post("/register", async (c) => {
    const body = await c.req
      .json<{
        policy?: string;
        specYaml?: string;
        targetSession?: string;
        intervalSeconds?: number;
        activeWakeIntervalSeconds?: number;
        scanIntervalSeconds?: number;
        registeredBySession?: string;
        watchedFilePath?: string;
        thresholdBytes?: number;
        thresholdTokens?: number;
        thresholdPercent?: number;
        thresholdCompactions?: number;
        thresholdFloorTokens?: number;
        requiresJobId?: string;
      }>()
      .catch(() => ({} as never));
    if (!body.policy) return c.json({ error: "policy is required" }, 400);
    if (!body.specYaml) return c.json({ error: "specYaml is required" }, 400);
    if (!body.targetSession) return c.json({ error: "targetSession is required" }, 400);
    if (typeof body.intervalSeconds !== "number") {
      return c.json({ error: "intervalSeconds is required" }, 400);
    }
    if (!body.registeredBySession) return c.json({ error: "registeredBySession is required" }, 400);
    // P18 supersede: a wire identity (X-OpenRig-Session) decides the recorded sender; the body's
    // registeredBySession is the claimed-era fallback for callers the header cannot name (shell CLI).
    const sender = requireSenderIdentity(c, { verb: "watchdog register", bodyClaim: body.registeredBySession });
    if (!sender.ok) return sender.response;
    try {
      const jobsRepo = getJobsRepo(c);
      const context = parseWatchdogSpec(body.specYaml).context;
      const isContextUsageThreshold = body.policy === "context-usage-threshold";
      const specWatchedFile = typeof context.watched_file === "string"
        ? context.watched_file
        : null;
      const specThresholdBytes = typeof context.threshold_bytes === "number"
        ? context.threshold_bytes
        : null;
      // Issue #1180 — token / percent-of-window units from the spec context block.
      const specThresholdTokens = typeof context.threshold_tokens === "number"
        ? context.threshold_tokens
        : null;
      const specThresholdPercent = typeof context.threshold_percent === "number"
        ? context.threshold_percent
        : null;
      const specThresholdCompactions = typeof context.threshold_compactions === "number"
        ? context.threshold_compactions
        : null;
      const specThresholdFloorTokens = typeof context.threshold_floor_tokens === "number"
        ? context.threshold_floor_tokens
        : null;
      const thresholdCompactions = isContextUsageThreshold
        ? (body.thresholdCompactions ?? specThresholdCompactions)
        : null;
      const thresholdFloorTokens = isContextUsageThreshold
        ? (body.thresholdFloorTokens ?? specThresholdFloorTokens)
        : null;
      const thresholdTokens = isContextUsageThreshold
        ? (body.thresholdTokens ?? specThresholdTokens)
        : null;
      const thresholdPercent = isContextUsageThreshold
        ? (body.thresholdPercent ?? specThresholdPercent)
        : null;
      const byteGated = isContextUsageThreshold &&
        (body.thresholdBytes ?? specThresholdBytes) != null && thresholdTokens == null && thresholdPercent == null
        && thresholdCompactions == null && thresholdFloorTokens == null;
      const specRequiresJobId = typeof context.requires === "string"
        ? context.requires
        : null;
      const watchedFilePath = isContextUsageThreshold
        ? (body.watchedFilePath ?? specWatchedFile ?? jobsRepo.findTranscriptPath(body.targetSession))
        : null;
      if (isContextUsageThreshold && byteGated) {
        try {
          if (!watchedFilePath || !statSync(watchedFilePath).isFile()) throw new Error("not a file");
        } catch {
          throw new WatchdogJobsError(
            "watched_file_unresolved",
            `no readable transcript file could be resolved for ${body.targetSession}`,
            { targetSession: body.targetSession, watchedFilePath },
          );
        }
      }
      // A file named for this registration (`--watched-file`, or `watchedFilePath` on the API) wins over the spec's own
      // `context.watched_file`, as the binding above already does. The stored spec names it too, so the engine keeps
      // watching the file this registration bound.
      const specYaml = isContextUsageThreshold && body.watchedFilePath && body.watchedFilePath !== specWatchedFile
        ? withWatchedFile(body.specYaml, body.watchedFilePath)
        : body.specYaml;
      const { job, replaced } = jobsRepo.registerReplacing({
        policy: body.policy,
        specYaml,
        targetSession: body.targetSession,
        intervalSeconds: body.intervalSeconds,
        activeWakeIntervalSeconds: body.activeWakeIntervalSeconds,
        scanIntervalSeconds: body.scanIntervalSeconds,
        registeredBySession: sender.session,
        watchedFilePath,
        thresholdBytes: isContextUsageThreshold
          ? (body.thresholdBytes ?? specThresholdBytes)
          : null,
        thresholdTokens,
        thresholdPercent,
        thresholdCompactions,
        thresholdFloorTokens,
        requiresJobId: isContextUsageThreshold
          ? (body.requiresJobId ?? specRequiresJobId)
          : null,
      });
      getEventBus(c).emit({
        type: "watchdog.job_registered",
        jobId: job.jobId,
        policy: job.policy,
        targetSession: job.targetSession,
        registeredBy: job.registeredBySession,
      });
      // #3437: an auto-registered policy keeps one row per target; say which rows this one replaced.
      return c.json(replaced.length > 0 ? { ...job, replaced } : job, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // The selector shortcuts. Literal paths, before any /:job_id route.
  app.post("/pause", async (c) => {
    const db = getDb(c);
    if (!db) {
      return c.json({ error: "internal_error",
        message: "the queue's wake records can't be read, so a --rig/--session pause can't tell which jobs the queue owns" }, 500);
    }
    try {
      const body = await readJsonBody(c);
      const result = pauseBySelector(db, getJobsRepo(c), body);
      const reason = (body as { reason?: string }).reason?.trim() ? (body as { reason: string }).reason : null;
      for (const paused of result.paused) {
        getEventBus(c).emit({ type: "watchdog.job_paused", jobId: paused.jobId, pausedUntil: paused.pausedUntil, reason });
      }
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/resume", async (c) => {
    const db = getDb(c);
    if (!db) return c.json({ error: "internal_error", message: "the database handle is unavailable" }, 500);
    try {
      const body = await readJsonBody(c);
      const result = resumeBySelector(db, getJobsRepo(c), body);
      for (const resumed of result.resumed) {
        getEventBus(c).emit({ type: "watchdog.job_resumed", jobId: resumed.jobId, trigger: "operator", nextDueAt: resumed.nextDueAt });
      }
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // GET /list — every watchdog job, as an array (unchanged). With state, target, limit or after present, one page:
  // { jobs, nextAfter }, filtered and paged in the repository, so the answer is bounded by the page (the database still
  // sorts every job the filter selects). An empty state selection filters no state. A null nextAfter means the page
  // completes the selection, so a limit never reads as the whole list.
  // Literal path before /:job_id (per Phase A R1 SSE route-order lesson).
  app.get("/list", (c) => {
    // A job whose stored spec the daemon can't use carries `invalid` (its code, field and message); the others are unchanged.
    const engine = getPolicyEngine(c);
    const decorate = (jobs: WatchdogJob[]) => engine ? jobs.map((job) => {
      const invalid = engine.invalidSpec(job);
      return invalid ? { ...job, invalid } : job;
    }) : jobs;
    const states = (c.req.queries("state") ?? []).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
    const target = c.req.query("target");
    const limitText = c.req.query("limit");
    const after = c.req.query("after");
    if (c.req.query("state") === undefined && target === undefined && limitText === undefined && after === undefined) {
      return c.json(decorate(getJobsRepo(c).listAll()));
    }
    const unknown = states.filter((s) => !WATCHDOG_JOB_STATES.includes(s as WatchdogJobState));
    if (unknown.length > 0) {
      return c.json({ error: "state_invalid", message: "state must be one of active, stopped or terminal", states: unknown }, 400);
    }
    const limit = limitText === undefined ? undefined : Number(limitText);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > WATCHDOG_LIST_PAGE_MAX)) {
      return c.json({ error: "limit_invalid", message: `limit must be a whole number from 1 to ${WATCHDOG_LIST_PAGE_MAX}`, limit: limitText }, 400);
    }
    try {
      const page = getJobsRepo(c).listPage({ states: states as WatchdogJobState[], target, limit, after });
      return c.json({ jobs: decorate(page.jobs), nextAfter: page.nextAfter });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // SSE for watchdog.* events. MUST precede /:job_id so the literal
  // path wins. Per Phase A R1 SSE route-order lesson.
  const sseHandler = (c: Parameters<typeof streamSSE>[0]) => {
    const eventBus = getEventBus(c);
    return streamSSE(c, async (stream) => {
      const unsubscribe = eventBus.subscribe((event) => {
        if (
          event.type !== "watchdog.evaluation_fired" &&
          event.type !== "watchdog.evaluation_skipped" &&
          event.type !== "watchdog.evaluation_terminal" &&
          event.type !== "watchdog.job_registered" &&
          event.type !== "watchdog.job_stopped" &&
          event.type !== "watchdog.job_updated" &&
          event.type !== "watchdog.job_paused" &&
          event.type !== "watchdog.job_resumed"
        ) return;
        const sse = { id: String(event.seq), data: JSON.stringify(event) };
        stream.writeSSE(sse).catch(() => {});
      });
      try {
        await new Promise<void>((resolve) => stream.onAbort(() => resolve()));
      } finally {
        unsubscribe();
      }
    });
  };

  app.get("/sse", sseHandler);
  app.get("/watch", sseHandler);

  app.get("/:job_id/status", (c) => {
    const jobId = c.req.param("job_id");
    const job = getJobsRepo(c).getById(jobId);
    if (!job) return c.json({ error: "job_not_found", jobId }, 404);
    const recentHistory = getHistoryLog(c).listForJob(jobId, 20);
    // #3643: the quiet count comes from the engine that evaluates the jobs; without one nothing is counted, so it's left out.
    const engine = getPolicyEngine(c);
    const pause = job.pausedAt === null ? {} : { pause: pauseStatus(job) };
    if (!engine) return c.json({ job, recentHistory, ...pause });
    const invalid = engine.invalidSpec(job);
    return c.json({ job, recentHistory, quiet: engine.quietCount(jobId), ...(invalid ? { invalid } : {}), ...pause });
  });

  app.post("/:job_id/stop", async (c) => {
    const jobId = c.req.param("job_id");
    const body = await c.req
      .json<{ reason?: string }>()
      .catch(() => ({} as { reason?: string }));
    try {
      const job = getJobsRepo(c).stop(jobId, body.reason ?? "operator_stopped");
      getEventBus(c).emit({
        type: "watchdog.job_stopped",
        jobId: job.jobId,
        reason: body.reason ?? "operator_stopped",
      });
      return c.json(job);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/:job_id/pause", async (c) => {
    const jobId = c.req.param("job_id");
    try {
      const body = await readJsonBody(c);
      const result = pauseWatchdogJob(getJobsRepo(c), jobId, body);
      getEventBus(c).emit({ type: "watchdog.job_paused", jobId, pausedUntil: result.pausedUntil, reason: result.job.pauseReason });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/:job_id/resume", async (c) => {
    const jobId = c.req.param("job_id");
    try {
      const result = resumeWatchdogJob(getJobsRepo(c), jobId);
      if (result.resumed) {
        getEventBus(c).emit({ type: "watchdog.job_resumed", jobId, trigger: "operator", nextDueAt: result.nextDueAt });
      }
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // Only these three can change; naming anything else is refused rather than quietly ignored.
  app.post("/:job_id/update", async (c) => {
    const jobId = c.req.param("job_id");
    const body = await c.req.json<unknown>().catch(() => ({}));
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return c.json({ error: "body must be a JSON object" }, 400);
    }
    try {
      const fixed = Object.keys(body).filter((key) => !["intervalSeconds", "message", "specYaml"].includes(key));
      if (fixed.length > 0) {
        throw new WatchdogJobsError(
          "field_not_updatable",
          `${fixed.join(", ")} cannot be changed on an existing watchdog job; only intervalSeconds, message and specYaml can`,
          { fields: fixed },
        );
      }
      const result = updateWatchdogJob(getJobsRepo(c), jobId, body as Record<string, unknown>);
      if (result.changed.length > 0) {
        getEventBus(c).emit({ type: "watchdog.job_updated", jobId, changed: result.changed });
      }
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/:job_id", (c) => {
    const jobId = c.req.param("job_id");
    const job = getJobsRepo(c).getById(jobId);
    if (!job) return c.json({ error: "job_not_found", jobId }, 404);
    return c.json(job);
  });

  return app;
}

/** A request body as JSON: an empty body is `{}`; one that doesn't parse is refused before anything changes. */
async function readJsonBody(c: { req: { text(): Promise<string> } }): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try { return JSON.parse(text) as unknown; }
  catch { throw new WatchdogJobsError("field_unknown", "the request body is malformed JSON"); }
}

/** A paused job's pause, as `status` shows it: when it began and ends, why, and when it next fires. */
function pauseStatus(job: WatchdogJob) {
  const nextDueAt = projectedNextFire(job, Date.now()).nextDueAt;
  return {
    pausedAt: job.pausedAt,
    pausedUntil: job.pausedUntil,
    reason: job.pauseReason,
    nextDueAt,
    effect: job.pausedUntil
      ? `Paused until ${job.pausedUntil}; it resumes on its own then and next fires at ${nextDueAt}.`
      : `Paused with no end; it fires again only after rig watchdog resume ${job.jobId}.`,
  };
}

/** The spec with `context.watched_file` set to the named file; everything else in it is kept as written. */
function withWatchedFile(specYaml: string, watchedFile: string): string {
  const doc = parseDocument(specYaml);
  // A `context:` left empty (or `~`) reads as no context, and a path can't be set inside it: give it one holding the file.
  if (isMap(doc.get("context", true))) doc.setIn(["context", "watched_file"], watchedFile);
  else doc.set("context", doc.createNode({ watched_file: watchedFile }));
  return doc.toString();
}
