import nodePath from "node:path";
import { Hono } from "hono";
import type { BootstrapOrchestrator } from "../domain/bootstrap-orchestrator.js";
import type { BootstrapRepository } from "../domain/bootstrap-repository.js";
import type { EventBus } from "../domain/event-bus.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { bundleInstallChecks, writeInstallAudit } from "./bundles.js";
import { routingFailureWarnings } from "../domain/bundle-content-routing.js";
import { teamLifecyclePolicyResponse } from "./team-lifecycle-policy.js";

export const bootstrapRoutes = new Hono();

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    bootstrapOrchestrator: c.get("bootstrapOrchestrator" as never) as BootstrapOrchestrator,
    bootstrapRepo: c.get("bootstrapRepo" as never) as BootstrapRepository,
    eventBus: c.get("eventBus" as never) as EventBus,
    rigRepo: c.get("rigRepo" as never) as RigRepository | undefined,
  };
}

/** Map failed plan result to HTTP status using structured stage codes */
function planFailureStatus(result: { stages: Array<{ stage: string; status: string; detail: unknown }> }): 400 | 409 | 500 {
  const failedStage = result.stages.find((s) => s.status === "failed" || s.status === "blocked");
  if (!failedStage) return 500;

  if (failedStage.stage === "resolve_spec") {
    const detail = failedStage.detail as { code?: string } | undefined;
    if (detail?.code === "file_not_found" || detail?.code === "parse_error" || detail?.code === "validation_failed" || detail?.code === "invalid_cwd") {
      return 400;
    }
    return 500;
  }

  if (failedStage.status === "blocked") return 409;
  return 500;
}

// POST /api/bootstrap/plan
bootstrapRoutes.post("/plan", async (c) => {
  const { bootstrapOrchestrator, eventBus } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const sourceRef = typeof body["sourceRef"] === "string" ? body["sourceRef"] : "";
  const cwdOverride = typeof body["cwdOverride"] === "string" ? body["cwdOverride"] : undefined;

  if (!sourceRef) {
    return c.json({ error: "sourceRef is required" }, 400);
  }

  // Concurrency lock — consistent state during plan
  if (!bootstrapOrchestrator.tryAcquire(sourceRef)) {
    return c.json({ error: "Bootstrap already in progress for this spec", code: "conflict" }, 409);
  }

  try {
    const result = await bootstrapOrchestrator.bootstrap({
      mode: "plan",
      sourceRef,
      cwdOverride,
      sourceKind: typeof body["sourceKind"] === "string" ? body["sourceKind"] : undefined,
    });

    if (result.status === "planned") {
      eventBus.emit({
        type: "bootstrap.planned",
        runId: result.runId,
        sourceRef,
        stages: result.stages.length,
      });
      return c.json(result, 200);
    }

    // Plan failed — emit failed event, return appropriate status
    eventBus.emit({ type: "bootstrap.failed", runId: result.runId, sourceRef, error: result.errors[0] ?? "plan failed" });
    return c.json(result, planFailureStatus(result));
  } finally {
    bootstrapOrchestrator.release(sourceRef);
  }
});

// POST /api/bootstrap/apply
bootstrapRoutes.post("/apply", async (c) => {
  const { bootstrapOrchestrator, bootstrapRepo, eventBus, rigRepo } = getDeps(c);
  const body: Record<string, unknown> = await c.req.json().catch(() => ({}));
  const policy = teamLifecyclePolicyResponse(c, "start", null);
  if (policy) return policy;
  const sourceRef = typeof body["sourceRef"] === "string" ? body["sourceRef"] : "";

  if (!sourceRef) {
    return c.json({ error: "sourceRef is required" }, 400);
  }

  // Concurrency lock — acquire before creating run
  if (!bootstrapOrchestrator.tryAcquire(sourceRef)) {
    return c.json({ error: "Bootstrap already in progress for this spec", code: "conflict" }, 409);
  }

  const sourceKind = typeof body["sourceKind"] === "string" ? body["sourceKind"] : "rig_spec";
  const autoApprove = body["autoApprove"] === true;
  const cwdOverride = typeof body["cwdOverride"] === "string" ? body["cwdOverride"] : undefined;
  const approvedActionKeys = Array.isArray(body["approvedActionKeys"]) ? body["approvedActionKeys"] as string[] : undefined;

  try {
    // A .rigbundle takes the install route's checks here too, as on every other door that launches one (rig up, MCP
    // rig_up, POST /api/up): manifest safety, compatibility (with the same skipVersionCheck override) and a running rig of
    // that name. A refusal starts no run.
    const cliVersion = typeof body["cliVersion"] === "string" ? body["cliVersion"] : undefined;
    let bundleMeta: { bundleManifest: Record<string, unknown>; rigName: string | undefined; warnings?: string[] } | undefined;
    if (sourceKind === "rig_bundle") {
      const checked = await bundleInstallChecks(sourceRef, { onVersionShortfall: "warn", skipVersionCheck: body["skipVersionCheck"] === true, force: body["force"] === true, cliVersion, rigRepo });
      if (!checked.ok) return c.json(checked.body, checked.status);
      bundleMeta = checked.installMeta;
    }
    const audit = (outcome: "success" | "failed" | "partial", rigId?: string, routingFailures?: Array<{ kind: string; error: string }>) => {
      if (bundleMeta) writeInstallAudit({ bundlePath: sourceRef, outcome, targetRigId: rigId, targetRigName: bundleMeta.rigName, cliVersion,
        bundleManifest: bundleMeta.bundleManifest, routingFailures });
    };

    // Pre-create run + set running + emit started BEFORE orchestrator work
    const run = bootstrapRepo.createRun(sourceKind, sourceRef);
    bootstrapRepo.updateRunStatus(run.id, "running");
    eventBus.emit({ type: "bootstrap.started", runId: run.id, sourceRef });

    let result;
    try {
      result = await bootstrapOrchestrator.bootstrap({
        mode: "apply",
        sourceRef,
        sourceKind,
        cwdOverride,
        autoApprove,
        approvedActionKeys,
        runId: run.id,
      });
    } catch (err) {
      // Exception boundary: update run to failed, emit failed event
      bootstrapRepo.updateRunStatus(run.id, "failed");
      audit("failed");
      const errorMsg = (err as Error).message ?? "bootstrap failed";
      eventBus.emit({ type: "bootstrap.failed", runId: run.id, sourceRef, error: errorMsg });
      return c.json({ runId: run.id, status: "failed", error: errorMsg }, 500);
    }

    // A pod-aware (v2) bundle routed its contents before launch; a legacy v1 bundle routes them once it has installed, as
    // POST /api/up and POST /api/bundles/install do. Routing never fails the launch; its failures go to the audit.
    if (bundleMeta && (result.status === "completed" || result.status === "partial")) {
      const routing = result.bundleRouting ?? (result.status === "completed" ? await bootstrapOrchestrator.routeBundleContents(sourceRef) : undefined);
      const warnings = [...((result as { warnings?: string[] }).warnings ?? [])];
      if (!result.bundleRouting) warnings.push(...(routing?.warnings ?? []).filter((w) => !warnings.includes(w)), ...routingFailureWarnings(routing));
      Object.assign(result, routing ?? {}, { warnings });
      audit(result.status === "completed" ? "success" : "partial", result.rigId, routing?.routingFailures);
    } else {
      audit("failed", undefined, result.bundleRouting?.routingFailures);
    }
    // The shared checks' warnings (a version shortfall, an unreadable minimum) reach the caller with the result, whatever it is.
    if (bundleMeta?.warnings?.length) Object.assign(result, { warnings: [...((result as { warnings?: string[] }).warnings ?? []), ...bundleMeta.warnings.filter((w) => !((result as { warnings?: string[] }).warnings ?? []).includes(w))] });
    if (result.status === "completed") {
      eventBus.emit({ type: "bootstrap.completed", runId: result.runId, rigId: result.rigId!, sourceRef });
      return c.json(result, 201);
    } else if (result.status === "partial") {
      const completedCount = result.stages.filter((s) => s.status === "ok").length;
      const failedCount = result.stages.filter((s) => s.status === "failed" || s.status === "blocked").length;
      eventBus.emit({ type: "bootstrap.partial", runId: result.runId, sourceRef, rigId: result.rigId, completed: completedCount, failed: failedCount });
      return c.json(result, 200);
    } else {
      const errorMsg = result.errors[0] ?? "bootstrap failed";
      eventBus.emit({ type: "bootstrap.failed", runId: result.runId, sourceRef, error: errorMsg });
      const hasBlocked = result.stages.some((s) => s.status === "blocked");
      const hasBadRequest = result.stages.some((s) => {
        if (s.stage !== "resolve_spec") return false;
        const detail = s.detail as { code?: string } | undefined;
        return detail?.code === "file_not_found" || detail?.code === "parse_error" || detail?.code === "validation_failed" || detail?.code === "invalid_cwd";
      });
      return c.json(result, hasBlocked ? 409 : hasBadRequest ? 400 : 500);
    }
  } finally {
    bootstrapOrchestrator.release(sourceRef);
  }
});

// GET /api/bootstrap/:id
bootstrapRoutes.get("/:id", (c) => {
  const { bootstrapRepo } = getDeps(c);
  const id = c.req.param("id")!;

  const run = bootstrapRepo.getRun(id);
  if (!run) {
    return c.json({ error: "Bootstrap run not found" }, 404);
  }

  const actions = bootstrapRepo.getRunActions(id);
  return c.json({ ...run, actions });
});

// GET /api/bootstrap
bootstrapRoutes.get("/", (c) => {
  const { bootstrapRepo } = getDeps(c);
  return c.json(bootstrapRepo.listRuns());
});
