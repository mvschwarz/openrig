import { resolveQueueWriterProvenance } from "./queue-writer-runtime.js";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import * as path from "node:path";
import type { EventBus } from "../domain/event-bus.js";
import { QueueRepositoryError } from "../domain/queue-repository.js";
import {
  WorkflowInstanceError,
  WorkflowProjectorError,
  type WorkflowRuntime,
} from "../domain/workflow-runtime.js";
import { normalizeWorkflowScope, WorkflowScopeError, type WorkflowScope } from "../domain/workflow-scope.js";
import { ProjectReadError } from "../domain/workspace/project-catalog.js";
import { declaredProject } from "../domain/workspace/project-read.js";
import { WorkflowSpecError, type WorkflowSpecCache } from "../domain/workflow-spec-cache.js";
import { unregisterWorkflowSpecs, WorkflowSpecUnregisterError } from "../domain/workflow-spec-unregister.js";
import { WorkflowHumanDestinationError } from "../domain/workflow-human-destination.js";
import { requireSenderIdentity } from "./require-sender-identity.js";

/**
 * Workflow runtime HTTP routes (PL-004 Phase D). Backs `rig workflow` CLI.
 *
 * Per Phase A R1 SSE route-order lesson: SSE/literal paths mounted
 * BEFORE bare-param /:instance_id catchall.
 *
 * Endpoints:
 *   POST /api/workflow/validate         validate a spec by file path
 *   POST /api/workflow/instantiate      create instance + entry qitem
 *   POST /api/workflow/project          close packet + project next (transactional-scribe)
 *   GET  /api/workflow/list             list instances by status
 *                                       (?finished=counts: { counts, instances }, finished ones only counted)
 *   GET  /api/workflow/sse              SSE stream of workflow.* events
 *   GET  /api/workflow/watch            alias of /sse
 *   GET  /api/workflow/:instance_id     show one instance
 *   GET  /api/workflow/:instance_id/trace  instance + trail
 *   POST /api/workflow/:instance_id/continue  inspect (idempotent)
 */
export function workflowRoutes(): Hono {
  const app = new Hono();

  function getRuntime(c: { get: (key: string) => unknown }): WorkflowRuntime {
    return c.get("workflowRuntime" as never) as WorkflowRuntime;
  }
  function getEventBus(c: { get: (key: string) => unknown }): EventBus {
    return c.get("eventBus" as never) as EventBus;
  }

  function errorResponse(
    c: { json: (body: unknown, status?: number) => Response },
    err: unknown,
  ): Response {
    if (err instanceof WorkflowScopeError) {
      return c.json({ error: err.code, message: err.message }, 400);
    }
    if (err instanceof WorkflowSpecUnregisterError) {
      return c.json({ error: err.code, message: err.message }, err.code === "spec_not_found" ? 404 : 400);
    }
    if (err instanceof WorkflowHumanDestinationError) {
      return c.json({ error: err.code, message: err.message, ...err.details }, 409);
    }
    if (err instanceof WorkflowSpecError) {
      // OPR.0.4.6.WF1 FR-7 (guard round-2 blocker): the new strict-
      // validation rejections (spec_unknown_key, spec_field_invalid)
      // are operator/spec misuse — structured 400s, never 500s (the
      // same class as the FR-5 conflict mapping, on the spec branch).
      const status =
        err.code === "spec_file_missing" || err.code === "lifecycle_manifest_missing" || err.code === "lifecycle_member_missing" ? 404
        : err.code === "spec_yaml_invalid" || err.code === "spec_shape_invalid" || err.code === "spec_field_missing" ? 400
        : err.code === "spec_unknown_key" || err.code === "spec_field_invalid" ? 400
        : err.code === "spec_gates_removed" || err.code === "spec_prefer_mode_removed" || err.code === "spec_branch_key_invalid" || err.code === "spec_harness_invalid" ? 400
        : err.code.startsWith("lifecycle_") ? 400
        : err.code === "generated_spec_identity_collision" ? 409
        : err.code === "spec_not_found" ? 404
        : 500;
      return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status as 200);
    }
    if (err instanceof WorkflowInstanceError) {
      // OPR.0.4.6.WF1 FR-5 (guard blocker 1): the optimistic-concurrency
      // loser gets the STRUCTURED conflict class — HTTP 409 with
      // expectedVersion/actualVersion in the body — never a 500.
      const status =
        err.code === "instance_not_found" ? 404
        : err.code === "instance_version_conflict" || err.code === "lifecycle_revision_conflict" || err.code === "failure_occurrence_not_unresolved" ? 409
        : 500;
      return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status as 200);
    }
    if (err instanceof WorkflowProjectorError) {
      const status =
        err.code === "instance_not_active" || err.code === "packet_not_on_frontier" || err.code === "packet_already_closed" ? 409
        : err.code === "frontier_packet_required" || err.code === "frontier_binding_indeterminate" ? 409
        : err.code === "failure_occurrence_required" || err.code === "failure_occurrence_not_unresolved" || err.code === "failure_occurrence_replay_indeterminate" || err.code === "failure_occurrence_replay_conflict" ? 409
        : err.code === "instance_not_abortable" || err.code === "instance_not_resumable" ? 409
        : err.code === "lifecycle_operation_conflict" || err.code === "lifecycle_replay_indeterminate" || err.code === "workflow_start_conflict" || err.code === "workflow_start_indeterminate" ? 409
        : err.code === "workflow_start_key_invalid" ? 400
        : err.code === "lifecycle_identity_invalid" || err.code === "lifecycle_not_eligible" || err.code === "lifecycle_receipt_required" ? 400
        : err.code.startsWith("acceptance_") || err.code === "abort_reason_required" ? 400
        : err.code === "spec_not_cached" || err.code === "current_step_unknown" ? 409
        : err.code === "no_next_step" || err.code === "next_owner_unresolved" || err.code === "next_owner_ambiguous" ? 400
        : err.code === "spec_invalid" || err.code === "entry_owner_unresolved" || err.code === "spec_no_steps" ? 400
        // R3 fix (guard blocker): map allowed_exits projection-time
        // rejection to 400 so the public surface (HTTP API + CLI) is
        // honest about operator/spec misuse instead of falsifying it
        // as 500 internal-server-error.
        : err.code === "exit_not_allowed" ? 400
        // OPR.0.4.6.WF2 (guard blocker 2): the new language/routing
        // failures are EXPECTED operator/spec errors, never 500s.
        // Authoring-time boundaries -> 400; live-state conflicts -> 409.
        : err.code === "host_pin_remote_unsupported" ? 400
        : err.code === "gate_target_unresolved" || err.code === "gate_handler_unresolved" ? 400
        : err.code === "gate_human_fields_missing" || err.code === "gate_owner_unresolved" || err.code === "gate_missing" ? 400
        : err.code === "harness_pin_unsatisfied" ? 409
        // OPR.0.4.6.WF5 FR-4: resume rejections — live-state conflicts
        // -> 409 (wrong instance state), unrecoverable-binding /
        // spec-drift -> 409 (state-vs-spec conflict, operator-fixable).
        : err.code === "instance_not_failed" ? 409
        : err.code === "resume_step_unrecoverable" || err.code === "resume_step_missing_from_spec" ? 409
        : err.code === "branch_target_missing" ? 409
        // OPR.0.4.6.FAC1 (guard code-review blocker at 6e991a9d): the new
        // bound-rig errors are EXPECTED operator/spec rejections, not 500s
        // — the same authoring-boundary(400)/live-state-conflict(409) split.
        // bound_rig_unknown = explicit --rig names an unregistered rig
        // (authoring misuse → 400); bound_rig_role_uncovered = the bound
        // rig structurally declares no seat for a required role at
        // instantiate (spec/rig mismatch → 400); bound_rig_not_found = a
        // persisted bound rig vanished mid-run (live state-vs-instance
        // conflict → 409, the harness_pin/instance_version_conflict class).
        : err.code === "bound_rig_unknown" || err.code === "bound_rig_role_uncovered" || err.code === "bound_pod_unknown" || err.code === "bound_pod_invalid" ? 400
        : err.code === "bound_rig_not_found" ? 409
        : err.code === "packet_not_found" ? 404
        : 500;
      return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status as 200);
    }
    if (err instanceof QueueRepositoryError) {
      const status =
        err.code === "unknown_destination_rig" || err.code === "unbound_destination_pod" ? 400
        : err.code === "qitem_not_found" ? 404
        : err.code === "workflow_frontier_packet" ? 400
        : 500;
      return c.json({ error: err.code, message: err.message, ...(err.meta ?? {}) }, status as 200);
    }
    const message = err instanceof Error ? err.message : "internal error";
    return c.json({ error: "internal_error", message }, 500);
  }

  app.post("/validate", async (c) => {
    const body = await c.req.json<{ specPath?: string }>().catch(() => ({} as never));
    if (!body.specPath) return c.json({ error: "specPath is required" }, 400);
    try {
      const result = getRuntime(c).validate(body.specPath);
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/compile", async (c) => {
    const body = await c.req.json<{ missionPath?: string; operationKey?: string }>().catch(() => ({} as never));
    if (!body.missionPath) return c.json({ error: "missionPath is required" }, 400);
    try {
      return c.json(getRuntime(c).compileLifecycle(body.missionPath, body.operationKey));
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/instantiate-lifecycle", async (c) => {
    const body = await c.req.json<{
      missionPath?: string;
      operationKey?: string;
      rootObjective?: string;
      createdBySession?: string;
      entryOwnerSession?: string;
      targetRig?: string;
    }>().catch(() => ({} as never));
    if (!body.missionPath) return c.json({ error: "missionPath is required" }, 400);
    if (!body.operationKey) return c.json({ error: "operationKey is required" }, 400);
    if (!body.rootObjective) return c.json({ error: "rootObjective is required" }, 400);
    if (!body.createdBySession) return c.json({ error: "createdBySession is required" }, 400);
    try {
      const result = await getRuntime(c).instantiateLifecycle({
        missionPath: body.missionPath,
        operationKey: body.operationKey,
        rootObjective: body.rootObjective,
        createdBySession: body.createdBySession,
        entryOwnerSession: body.entryOwnerSession,
        targetRig: body.targetRig,
      });
      return c.json(result, result.replayed ? 200 : 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/operations/:key", (c) => {
    try {
      const result = getRuntime(c).recoverOperation(c.req.param("key"));
      return result ? c.json(result) : c.json({ error: "operation_not_found", message: "No committed effect for this key. Retain it when retrying the original command." }, 404);
    } catch (err) { return errorResponse(c, err); }
  });

  app.get("/:instance_id/revision", (c) => {
    try { return c.json(getRuntime(c).inspectGraph(c.req.param("instance_id"))); }
    catch (err) { return errorResponse(c, err); }
  });

  app.post("/:instance_id/revision", async (c) => {
    const body = await c.req.json<Parameters<WorkflowRuntime["reviseGraph"]>[0]>().catch(() => ({} as never));
    try { return c.json(await getRuntime(c).reviseGraph({ ...body, instanceId: c.req.param("instance_id") })); }
    catch (err) { return errorResponse(c, err); }
  });

  app.on("POST", ["/instantiate", "/instantiate-keyed"], async (c) => {
    const keyed = c.req.path.endsWith("/instantiate-keyed");
    const body = await c.req
      .json<{
        specPath?: string;
        rootObjective?: string;
        operationKey?: unknown;
        runTitle?: unknown;
        createdBySession?: string;
        entryOwnerSession?: string;
        /** OPR.0.4.6.FAC1: overrides the spec's target.rig default. */
        targetRig?: string;
        targetPod?: string;
        /** Scope stamped on every packet the instance creates (migration 110). One that cannot be applied is
         *  ignored with an advisory; bare project/mission/slice/tags fields keep their old meaning: ignored. */
        scope?: { project?: unknown; mission?: unknown; slice?: unknown; tags?: unknown };
      } & Record<string, unknown>>()
      .catch(() => ({} as never));
    if (!body.specPath) return c.json({ error: "specPath is required" }, 400);
    if (!body.rootObjective) return c.json({ error: "rootObjective is required" }, 400);
    if (!body.createdBySession) return c.json({ error: "createdBySession is required" }, 400);
    if (keyed && (typeof body.operationKey !== "string" || !body.operationKey.trim())) return c.json({ error: "operationKey must be a nonempty string" }, 400);
    if (body.targetPod !== undefined && typeof body.targetPod !== "string") return c.json({ error: "targetPod must be a string" }, 400);
    try {
      const title = typeof body.runTitle === "string"
        ? Array.from(body.runTitle.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim()).slice(0, 120).join("") || undefined
        : undefined;
      const titleNote = body.runTitle !== undefined && body.runTitle !== title
        ? `Workflow run title normalized to ${title === undefined ? "untitled" : JSON.stringify(title)}.` : null;
      // A request can carry scope the route cannot apply: main accepted every such request, ignoring the key and
      // creating one unscoped instance, so this route does too. The instance is created unscoped, nothing the scope
      // named is recorded, and the response advisories say plainly that it was not applied. A scope that can be
      // applied (validated here, project in the workspace catalog) is stamped on every packet.
      let scope: WorkflowScope | null = null;
      let scopeFailure: string | null = null;
      if (body.scope !== undefined) {
        try {
          if (body.scope === null || typeof body.scope !== "object" || Array.isArray(body.scope)) {
            throw new WorkflowScopeError("scope_invalid", "scope must be an object: { project?, mission?, slice?, tags? }");
          }
          scope = normalizeWorkflowScope({ project: body.scope.project, mission: body.scope.mission, slice: body.scope.slice, tags: body.scope.tags });
          // The packets must show up under a project the workspace catalog declares (same lookup as the project reads).
          if (scope?.project && !(keyed && getRuntime(c).recoverOperation(body.operationKey as string))) declaredProject(c, scope.project);
        } catch (err) {
          if (err instanceof WorkflowScopeError || err instanceof ProjectReadError) {
            scope = null;
            scopeFailure = `${err.code}: ${err.message}`;
          } else {
            throw err;
          }
        }
      }
      const ignoredFields = ["project", "mission", "slice", "tags"].filter((field) => body[field] !== undefined);
      if (keyed && (scopeFailure || ignoredFields.length)) return c.json({ error: "keyed_scope_invalid", message: scopeFailure ?? `Ignored fields: ${ignoredFields.join(", ")}; send scope as an object.` }, 400);
      const result = await getRuntime(c).instantiate({
        specPath: body.specPath,
        rootObjective: body.rootObjective,
        ...(keyed ? { operationKey: body.operationKey as string } : {}),
        runTitle: title,
        createdBySession: body.createdBySession,
        entryOwnerSession: body.entryOwnerSession,
        targetRig: body.targetRig,
        targetPod: body.targetPod,
        ...(scope ? { scope } : {}),
      });
      const notes: string[] = [];
      if (ignoredFields.length > 0) {
        notes.push(`Ignored request body fields: ${ignoredFields.join(", ")}. Send scope as an object ({ project, mission, slice, tags }) to apply it. `
          + (scope ? "The instance carries the scope object's scope." : "The instance was created unscoped."));
      }
      if (scopeFailure) {
        notes.push(`Scope not applied (${scopeFailure}). Instance ${result.instance.instanceId} was created unscoped: its packets carry no project, mission, slice or tag scope. `
          + "Correct the scope and instantiate again for a scoped instance; that creates a second instance.");
      }
      if (notes.length === 0 && !titleNote) return c.json(result, result.replayed ? 200 : 201);
      return c.json({
        ...result,
        advisories: [...(result.advisories ?? []), ...notes, ...(titleNote ? [titleNote] : [])],
        ...(notes.length ? { scopeIgnored: { fields: [...ignoredFields, ...(scopeFailure ? ["scope"] : [])], message: notes.join(" ") } } : {}),
      }, result.replayed ? 200 : 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/project", async (c) => {
    const body = await c.req
      .json<{
        instanceId?: string;
        currentPacketId?: string;
        exit?: "handoff" | "waiting" | "done" | "failed";
        resultNote?: string;
        blockedOn?: string;
        closureEvidence?: Record<string, unknown>;
        actorSession?: string;
        nextOwnerSession?: string;
      }>()
      .catch(() => ({} as never));
    if (!body.instanceId) return c.json({ error: "instanceId is required" }, 400);
    if (!body.currentPacketId) return c.json({ error: "currentPacketId is required" }, 400);
    if (!body.exit) return c.json({ error: "exit is required" }, 400);
    // The agent that projected the step is the caller: its transport identity supersedes a declared actorSession, which is
    // used, labelled claimed, only when the caller has none.
    const actor = requireSenderIdentity(c, { verb: "workflow project", bodyClaim: body.actorSession });
    if (!actor.ok) return actor.response;
    try {
      const result = await getRuntime(c).project({
        instanceId: body.instanceId,
        currentPacketId: body.currentPacketId,
        exit: body.exit,
        resultNote: body.resultNote,
        blockedOn: body.blockedOn,
        closureEvidence: body.closureEvidence,
        actorSession: actor.session,
        ...resolveQueueWriterProvenance(c, actor),
        nextOwnerSession: body.nextOwnerSession,
      });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // OPR.0.4.6.WF1 FR-2 COMPLETION FIXBACK:
  // list/show/trace carry the derived deadline verdict — the ratified
  // FR-2 queryability clause ("queryable via list/show/trace … with
  // the evidence (step, owner, deadline, age)"). Additive field,
  // recomputed per read, never stored; one evaluator home
  // (workflow-deadline.ts). trace/continue inherit it via
  // runtime.continue()'s enriched instance.
  app.get("/list", (c) => {
    const status = c.req.query("status");
    const parsedStatus = status === "active" || status === "waiting" || status === "completed" || status === "failed" || status === "aborted" ? status : undefined;
    const rawLimit = c.req.query("limit");
    if (rawLimit !== undefined && (!/^[1-9]\d*$/.test(rawLimit) || Number(rawLimit) > 10000)) return c.json({ error: "limit_invalid", message: "limit must be an integer from 1 to 10000" }, 400);
    const fields = ["project", "mission", "slice", "rig", "name"] as const;
    const filters: { project?: string; mission?: string; slice?: string; rig?: string; name?: string; tags?: string[]; limit?: number } = {};
    for (const field of fields) {
      const value = c.req.query(field);
      if (value !== undefined) { if (!value.trim()) return c.json({ error: "filter_invalid", message: `${field} must not be empty` }, 400); filters[field] = value; }
    }
    const tags = c.req.queries("tag");
    if (tags?.some((tag) => !tag.trim())) return c.json({ error: "filter_invalid", message: "tag must not be empty" }, 400);
    if (tags?.length) filters.tags = tags;
    if (rawLimit !== undefined) filters.limit = Number(rawLimit);
    // #5295: opt-in, for a reader that needs only how many instances finished. Without it the full array is unchanged.
    if (c.req.query("finished") === "counts") return c.json(getRuntime(c).listUnfinishedWithCounts({ ...filters, status: parsedStatus }));
    return c.json(getRuntime(c).listInstancesWithDeadline(parsedStatus, Object.keys(filters).length ? filters : undefined));
  });

  // Lists every cached workflow_spec with an `isBuiltIn` flag computed
  // from whether the spec's source_path is
  // under the daemon's built-in starter directory. Mounted BEFORE
  // /:instance_id (Phase A R1 SSE route-order lesson) so the literal
  // `/specs` path isn't shadowed by the bare-param catchall.
  app.get("/specs", (c) => {
    const runtime = getRuntime(c);
    const builtinDirAbs = c.get("workflowBuiltinSpecsDir" as never) as string | undefined;
    const rows = runtime.specCache.listAll();
    const payload = rows.map((row) => ({
      name: row.name,
      version: row.version,
      purpose: row.purpose,
      targetRig: row.targetRig,
      coordinationTerminalTurnRule: row.coordinationTerminalTurnRule,
      sourcePath: row.sourcePath,
      cachedAt: row.cachedAt,
      isBuiltIn: builtinDirAbs ? isUnderDir(row.sourcePath, builtinDirAbs) : false,
    }));
    return c.json({ specs: payload });
  });

  // #2635: take a spec out of the registry by name[@version], or every version whose source
  // file is gone (pruneMissing). Pinned versions and files still in a scanned folder are kept and
  // named in `kept`. Mounted before /:instance_id like /specs.
  app.post("/specs/unregister", async (c) => {
    const body = await c.req.json<{ name?: string; version?: string; pruneMissing?: boolean }>().catch(() => ({} as never));
    const runtime = getRuntime(c);
    try {
      return c.json(unregisterWorkflowSpecs({
        cache: (c.get("workflowSpecCache" as never) as WorkflowSpecCache | undefined) ?? runtime.specCache,
        eventBus: getEventBus(c),
        name: body.name,
        version: body.version,
        pruneMissing: body.pruneMissing === true,
        scannedDirs: [c.get("workflowsFolderDir" as never) as string | undefined, c.get("workflowBuiltinSpecsDir" as never) as string | undefined],
      }));
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // SSE for workflow.* events. MUST precede /:instance_id (Phase A R1 lesson).
  const sseHandler = (c: Parameters<typeof streamSSE>[0]) => {
    const eventBus = getEventBus(c);
    return streamSSE(c, async (stream) => {
      const unsubscribe = eventBus.subscribe((event) => {
        if (
          event.type !== "workflow.revised" &&
          event.type !== "workflow.instantiated" &&
          event.type !== "workflow.step_closed" &&
          event.type !== "workflow.next_qitem_projected" &&
          event.type !== "workflow.completed" &&
          event.type !== "workflow.failed" &&
          // OPR.0.4.6.WF5 (rev1-r2 B2 fold): resumes stream live —
          // run/watch followers see the redrive, not a silent gap.
          event.type !== "workflow.resumed" &&
          event.type !== "workflow.routing_table_changed"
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

  // OPR.0.4.6.WF3 FR-4 — the ONE WF-3 mutation: re-route the current
  // frontier step (close+recreate+rebind, one scribe txn, in the
  // runtime).
  app.post("/:instance_id/route", async (c) => {
    const instanceId = c.req.param("instance_id");
    const body = await c.req
      .json<{ packetId?: string; toSession?: string; actorSession?: string; reason?: string }>()
      .catch(() => ({}) as never);
    if (!body.toSession) return c.json({ error: "toSession is required" }, 400);
    const actor = requireSenderIdentity(c, { verb: "workflow route", bodyClaim: body.actorSession });
    if (!actor.ok) return actor.response;
    try {
      const result = await getRuntime(c).route({
        instanceId,
        packetId: body.packetId,
        toSession: body.toSession,
        actorSession: actor.session,
        ...resolveQueueWriterProvenance(c, actor),
        reason: body.reason,
      });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/:instance_id/resume", async (c) => {
    const instanceId = c.req.param("instance_id");
    const body = await c.req
      .json<{ occurrenceId?: string; decision?: string; ownerSession?: string; actorSession?: string }>()
      .catch(() => ({}) as never);
    // An empty ownerSession is not refused: the runtime resolves the owner and says why in ownerNote.
    if (body.ownerSession !== undefined && typeof body.ownerSession !== "string") {
      return c.json({ error: "ownerSession must be a string when given" }, 400);
    }
    const actor = requireSenderIdentity(c, { verb: "workflow resume", bodyClaim: body.actorSession });
    if (!actor.ok) return actor.response;
    try {
      const result = await getRuntime(c).resume({
        instanceId,
        occurrenceId: body.occurrenceId,
        decision: body.decision,
        ownerSession: body.ownerSession,
        actorSession: actor.session,
        ...resolveQueueWriterProvenance(c, actor),
      });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/:instance_id/abort", async (c) => {
    const instanceId = c.req.param("instance_id");
    const body = await c.req.json<{ reason?: string; actorSession?: string }>().catch(() => ({} as never));
    if (!body.reason) return c.json({ error: "reason is required" }, 400);
    const actor = requireSenderIdentity(c, { verb: "workflow abort", bodyClaim: body.actorSession });
    if (!actor.ok) return actor.response;
    try {
      return c.json(await getRuntime(c).abort({ instanceId, reason: body.reason, actorSession: actor.session,
        ...resolveQueueWriterProvenance(c, actor) }));
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/:instance_id/trace", (c) => {
    const instanceId = c.req.param("instance_id");
    try {
      const result = getRuntime(c).continue(instanceId, { fullHistory: c.req.query("full") === "true" });
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/:instance_id/continue", (c) => {
    const instanceId = c.req.param("instance_id");
    try {
      const result = getRuntime(c).continue(instanceId);
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/:instance_id/guidance", (c) => {
    try {
      return c.json(getRuntime(c).guidance(c.req.param("instance_id"), {
        packetId: c.req.query("packet"), component: c.req.query("component"), full: c.req.query("full") === "true",
      }));
    } catch (err) { return errorResponse(c, err); }
  });

  app.get("/:instance_id", (c) => {
    const instanceId = c.req.param("instance_id");
    const runtime = getRuntime(c);
    const inst = runtime.instanceStore.getById(instanceId);
    if (!inst) return c.json({ error: "instance_not_found", instanceId }, 404);
    // WF-1 FR-2 completion fixback: show carries the deadline verdict.
    const inspected = runtime.inspect(instanceId);
    return c.json({
      ...runtime.withDeadline(inst),
      guidance: runtime.guidance(instanceId),
      exceptionReadiness: runtime.exceptionReadiness(instanceId),
      exceptionObligations: runtime.exceptionObligations(instanceId),
      ...(inst.lifecycleBinding ? { reconciliation: runtime.inspectGraph(instanceId) } : {}),
      frontierPackets: inspected.frontier,
      failureOccurrences: inspected.failures,
      unknowns: inspected.unknowns,
      boundaryObligations: inspected.boundaryObligations,
    });
  });

  return app;
}

/**
 * Returns true when childPath resolves to a location strictly underneath
 * parentDir on disk. Both inputs are resolved to absolute paths first;
 * the parent comparison appends a trailing path.sep to avoid the
 * `/foo/bar-other` matching `/foo/bar` false-positive case.
 */
function isUnderDir(childPath: string, parentDir: string): boolean {
  const child = path.resolve(childPath);
  const parent = path.resolve(parentDir);
  if (child === parent) return false;
  const parentWithSep = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.startsWith(parentWithSep);
}
