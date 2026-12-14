import { streamSSE } from "hono/streaming";
import { Hono, type Context } from "hono";
import type { CoreAppJob } from "../domain/core-app-job.js";
import type { CoreAppCredential } from "../domain/core-app-access.js";
import { CoreAppAccess, CoreAppError, appObject } from "../domain/core-app-access.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import type { ExecRunEvents } from "../domain/exec-run-events.js";
import { streamRunEvents } from "./exec-runs.js";

/** Local-instance facade. The server's Host/Origin boundary still precedes this group. */
export function coreAppRoutes(opts: { access?: CoreAppAccess; operatorToken?: string | null; job?: CoreAppJob; runEvents?: ExecRunEvents }): Hono {
  const app = new Hono();
  const requireOwner = authBearerTokenMiddleware({ expectedToken: opts.operatorToken ?? null });
  app.onError((error, c) => {
    if (error instanceof CoreAppError) return c.json({ error: error.code, ...error.details }, error.status);
    throw error;
  });
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    try { await next(); } catch (error) {
      if (error instanceof CoreAppError) return c.json({ error: error.code, ...error.details }, error.status);
      throw error;
    }
  });
  app.use("/v1/*", async (c, next) => {
    if (c.req.path === "/api/apps/v1/credentials" || c.req.path.startsWith("/api/apps/v1/credentials/")) {
      // Provisioning is an owner act: the owner write route's own gate, unchanged. With no owner bearer configured that gate
      // passes any request, so an app credential (valid, revoked or malformed) must never ride that opening as the owner.
      if ((opts.operatorToken ?? null) === null && /^Bearer\s+orapp_/i.test(c.req.header("Authorization") ?? "")) throw new CoreAppError("unauthorized", 401);
      return requireOwner(c, next);
    } else {
      if (!opts.access) throw new CoreAppError("unauthorized", 401);
      c.set("coreAppCredential" as never, opts.access.authenticate(c.req.header("Authorization")) as never);
    }
    await next();
  });
  app.post("/v1/credentials", async c => {
    if (!opts.access) throw new CoreAppError("app_job_unavailable", 503);
    let body: unknown;
    try { body = await c.req.json(); } catch { throw new CoreAppError("invalid_body", 400); }
    return c.json(opts.access.issue(appObject(body)), 201);
  });
  app.delete("/v1/credentials/:credentialId", c => {
    if (!opts.access) throw new CoreAppError("app_job_unavailable", 503);
    opts.access.revoke(c.req.param("credentialId"));
    return c.json({ revoked: true });
  });
  app.get("/v1/capabilities", c => {
    const grant = credential(c).grant;
    const answers = grant.jobs.includes("human-answer");
    if (answers && !opts.job) throw new CoreAppError("app_job_unavailable", 503);
    opts.access!.assertAvailable();
    // A credential sees the jobs it was granted; a human-answer credential sees exactly what it did before run-read.
    return c.json({ contract: "openrig.core-app", version: 1,
      jobs: [
        ...(answers ? [{ id: "human-answer", requestKinds: ["structured-human-ask"], answerForms: ["option", "typed-reply"],
          actorAssurance: ["app-attributed"], independentHumanAuthentication: false, stableSubmissionIds: true, resultRead: true }] : []),
        ...(grant.runs ? [{ id: "run-read", runs: grant.runs, events: "sse", replay: ["Last-Event-ID", "replay=all"], gaps: true }] : []),
      ],
      app: { id: credential(c).appId, actors: credential(c).actors },
      ...(answers ? { refresh: { snapshot: true, events: "invalidation-only", pollAfterMs: 5000, reconnect: "reread-capabilities-needs-me-and-tracked-results" } } : {}),
      links: { ...(answers ? { needsMe: "/api/apps/v1/needs-me", events: "/api/apps/v1/events" } : {}),
        ...(grant.runs ? { runEvents: "/api/apps/v1/runs/{runId}/events" } : {}) } });
  });
  const job = () => { if (!opts.job) throw new CoreAppError("app_job_unavailable", 503); return opts.job; };
  /** The human-answer routes are for a credential granted that job (#4903: a run-read credential reads no questions). */
  const answering = (c: Context) => { opts.access!.requireJob(credential(c), "human-answer"); return job(); };
  const actor = (c: Context) => answering(c).actor(credential(c), c.req.query("actor"));
  app.get("/v1/needs-me", c => c.json(answering(c).needsMe(credential(c), actor(c), c.req.query("view"))));
  app.get("/v1/requests/:requestId", c => c.json(answering(c).snapshot(() => job().request(credential(c), c.req.param("requestId"), actor(c)))));
  app.get("/v1/requests/:requestId/result", c => c.json(answering(c).result(credential(c), c.req.param("requestId"), actor(c))));
  app.get("/v1/work/:qitemId", c => c.json(answering(c).work(credential(c), c.req.param("qitemId"), c.req.query("requestId") ?? "", actor(c))));
  app.get("/v1/answers/:answerId", c => c.json(answering(c).readAnswer(credential(c), c.req.param("answerId"), actor(c))));
  app.post("/v1/answers/:answerId", async c => {
    answering(c);
    let body: unknown; try { body = await c.req.json(); } catch { throw new CoreAppError("invalid_body", 400); }
    return c.json(await job().submit(credential(c), c.req.param("answerId"), body));
  });
  // #4903: one exec run's events, for a credential granted run-read in the rig of the run's row. Anything else (no grant,
  // another rig, a run or row erased, a run never seen) is the same 404, so run ids can't be probed. The credential is
  // checked again as items go out (at most once a second) and every 15 s, as the app's own stream is.
  app.get("/v1/runs/:runId/events", c => {
    const runId = c.req.param("runId"), auth = c.req.header("Authorization");
    const readable = (granted: ReturnType<typeof credential>) => {
      const run = opts.runEvents?.run(runId);
      const rig = run && !run.erasedAt ? opts.runEvents!.rowRig(runId) : null;
      return Boolean(rig && granted.grant.jobs.includes("run-read") && granted.grant.runs?.rigs.includes(rig));
    };
    // 404 with no content, as for a run that never existed (the issue's own answer), whatever the reason.
    if (!readable(credential(c))) return c.body(null, 404);
    // Checked at most once a second while items flow (a full replay is thousands of them), and on the stream's 15 s timer.
    let checkedAt = Date.now(), still = true;
    return streamRunEvents(c, opts.runEvents, runId, { allowed: () => {
      if (Date.now() - checkedAt < 1_000) return still;
      checkedAt = Date.now();
      try { still = readable(opts.access!.authenticate(auth)); } catch { still = false; }
      return still;
    } });
  });
  app.get("/v1/events", c => {
    const source = answering(c), auth = c.req.header("Authorization");
    // App-scoped invalidations carry no actor or raw event data. Each following read selects its own actor.
    return streamSSE(c, async stream => {
      const buffer: number[] = [];
      let overflow = false, revoked = false, stopped = false, wake: (() => void) | undefined;
      const signal = () => { wake?.(); wake = undefined; };
      const unsubscribe = source.bus.subscribe(event => {
        if (event.transient || !["queue.created", "queue.updated", "queue.answer_recorded", "mission_control.action_executed"].includes(event.type)) return;
        try { opts.access!.authenticate(auth); } catch { revoked = true; signal(); return; }
        if (buffer.length >= 500) overflow = true; else buffer.push(event.seq);
        signal();
      });
      const heartbeat = setInterval(signal, 15000);
      stream.onAbort(() => { stopped = true; clearInterval(heartbeat); unsubscribe(); signal(); });
      const reset = () => stream.writeSSE({ event: "reset", data: JSON.stringify({ kind: "reset", reason: "continuity-unproven" }) });
      const invalidate = (seq: number) => stream.writeSSE({ id: source.cursor(seq), event: "invalidate", data: JSON.stringify({ kind: "invalidate", cursor: source.cursor(seq), requestId: null }) });
      try {
        // Subscribe precedes the synchronous replay snapshot, so events crossing the boundary are buffered and deduped.
        const replay = source.eventReplay(c.req.header("Last-Event-ID"));
        if (!replay) { await reset(); return; }
        for (const seq of replay.sequences) {
          if (stopped || revoked || overflow) break;
          await invalidate(seq);
        }
        let consumed = replay.head;
        if (stopped) return;
        await stream.writeSSE({ event: "heartbeat", data: JSON.stringify({ kind: "heartbeat" }) });
        while (!stopped) {
          try { opts.access!.authenticate(auth); } catch { revoked = true; }
          if (revoked) return;
          if (overflow) { await reset(); return; }
          while (buffer.length && !stopped && !revoked && !overflow) {
            const seq = buffer.shift()!;
            if (seq <= consumed) continue;
            await invalidate(seq); consumed = seq;
          }
          if (overflow || revoked || stopped) continue;
          await new Promise<void>(resolve => { wake = resolve; });
          try { opts.access!.authenticate(auth); } catch { return; }
          if (!buffer.length && !stopped && !revoked && !overflow) await stream.writeSSE({ event: "heartbeat", data: JSON.stringify({ kind: "heartbeat" }) });
        }
      } finally { clearInterval(heartbeat); unsubscribe(); }
    });
  });
  app.all("/v1/*", c => c.json({ error: "not_found" }, 404));
  app.all("/*", c => c.json({ error: "unsupported_contract_version", supportedVersions: [1] }, 404));
  return app;
}

function credential(c: Context): CoreAppCredential { return c.get("coreAppCredential" as never) as CoreAppCredential; }
