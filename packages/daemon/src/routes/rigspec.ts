import fs from "node:fs";
import { Hono } from "hono";
import { teamLifecyclePolicyResponse } from "./team-lifecycle-policy.js";
import type { Context } from "hono";
import type { RigSpecExporter } from "../domain/rigspec-exporter.js";
import type { RigInstantiator, PodRigInstantiator } from "../domain/rigspec-instantiator.js";
import type { RigSpecPreflight } from "../domain/rigspec-preflight.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { LegacyRigSpecCodec } from "../domain/rigspec-codec.js";
import { RigSpecCodec } from "../domain/rigspec-codec.js";
import { LegacyRigSpecSchema } from "../domain/rigspec-schema.js";
import { RigSpecSchema } from "../domain/rigspec-schema.js";
import { rigPreflight } from "../domain/rigspec-preflight.js";
import { ExportRefusedError, RigNotFoundError } from "../domain/errors.js";
import { runtimeVersionProbeCwd } from "../adapters/preflight-exec.js";
import { execRuntimeProbe } from "../adapters/runtime-probe-exec.js";
import { RigSpecParseError, validateRigSpecImport } from "../domain/spec-validation-service.js";
import { reserveOperation, validOperationId } from "../domain/operation-correlation.js";

export const rigspecImportRoutes = new Hono();

function getDeps(c: { get: (key: string) => unknown }) {
  return {
    exporter: c.get("rigSpecExporter" as never) as RigSpecExporter,
    instantiator: c.get("rigInstantiator" as never) as RigInstantiator,
    preflight: c.get("rigSpecPreflight" as never) as RigSpecPreflight,
    podInstantiator: c.get("podInstantiator" as never) as PodRigInstantiator,
    rigRepo: c.get("rigRepo" as never) as RigRepository,
  };
}

/** What an export leaves out, for the X-OpenRig-Export-Warnings header on both formats. */
function exportWarnings(exporter: RigSpecExporter, rigId: string, podAware: boolean): Record<string, string> {
  const warnings: Array<{ logicalId: string; reason: string }> = [
    ...(podAware ? exporter.memberStartupNotCarried(rigId) : []),
    ...(podAware ? exporter.seatStartupTextNotCarried(rigId).map(logicalId => ({ logicalId, reason: "seat-specific startup text is not carried" })) : []),
    ...exporter.claudeAutoModeNotCarried(rigId).map((logicalId) => ({ logicalId, reason: "claude_auto_mode can't be read; not carried" })),
    ...exporter.claudeDeniedMcpServersNotCarried(rigId).map((logicalId) => ({ logicalId, reason: "claude_denied_mcp_servers can't be read; not carried" })),
    ...exporter.processLimitsNotCarried(rigId).map((logicalId) => ({ logicalId, reason: "process_limits can't be read; not carried" })),
    // #3395: what an export of a pooled rig drops: an unreadable stored pool block, and an edge that touches a pool agent.
    ...exporter.poolNotCarried(rigId).map((logicalId) => ({ logicalId, reason: "pool can't be read; not carried" })),
    ...exporter.poolEdgesNotCarried(rigId).map(({ from, to, kind }) => ({ logicalId: from, reason: `${kind} edge to ${to} touches a seat pool agent; not carried` })),
    ...exporter.watchdogsNotCarried(rigId).map((reason) => ({ logicalId: "watchdogs", reason: `${reason}; not carried` })),
  ];
  return warnings.length ? { "X-OpenRig-Export-Warnings": encodeURIComponent(JSON.stringify(warnings)) } : {};
}

// GET /api/rigs/:rigId/spec -> YAML
export function handleExportYaml(c: Context): Response {
  const rigId = c.req.param("rigId")!;
  const { exporter, rigRepo } = getDeps(c);

  try {
    const spec = exporter.exportRig(rigId);
    // Detect format: pod-aware RigSpec has `pods`, legacy has `schemaVersion`
    const isPodAware = "pods" in spec;
    const serialized = isPodAware
      ? RigSpecCodec.serialize(spec as import("../domain/types.js").RigSpec)
      : LegacyRigSpecCodec.serialize(spec as import("../domain/types.js").LegacyRigSpec);
    // Seats whose settings this export doesn't carry are named at the top of the file.
    const notCarried = exporter.launchAdditionsNotCarried(rigId)
      .map((seat) => `# Not carried: ${seat}'s launch additions (agent_file, append_system_prompt_file, plugin_dirs); add them back by hand.\n`);
    notCarried.push(...exporter.claudeMcpNotCarried(rigId)
      .map((seat) => `# Not carried: ${seat}'s claude_mcp: none; add it again if this exported copy is switched back to Claude.\n`));
    notCarried.push(...exporter.claudeAutoModeNotCarried(rigId)
      .map((seat) => `# Not carried: ${seat}'s claude_auto_mode, because the saved block can't be read; set it again with rig seat set-permissions --auto-mode.\n`));
    notCarried.push(...exporter.claudeDeniedMcpServersNotCarried(rigId)
      .map((seat) => `# Not carried: ${escapeControlChars(seat)}'s claude_denied_mcp_servers, because the saved list can't be read; set it again with rig seat set-permissions --denied-mcp-servers.\n`));
    notCarried.push(...exporter.processLimitsNotCarried(rigId)
      .map((seat) => `# Not carried: ${seat}'s process_limits, because the saved value can't be read; it stays stored as it is. Fix it by ` +
        "re-applying the spec with process_limits: { tasks_max: <N>, memory_max: <size> }, or clear it with process_limits: {} (an ordinary re-apply: a " +
        "first-start retry keeps an unreadable value as stored).\n"));
    notCarried.push(...exporter.poolNotCarried(rigId)
      .map((seat) => `# Not carried: ${seat}'s pool, because the saved block can't be read; it stays stored as it is. Fix it by ` +
        "re-applying the spec with a pool block that can be used, or clear it with pool: {}.\n"));
    notCarried.push(...exporter.poolEdgesNotCarried(rigId)
      .map(({ from, to, kind }) => `# Not carried: the ${kind} edge from ${from} to ${to}, because it touches a seat pool agent, which an export leaves out.\n`));
    // A reason can quote stored text with control characters (YAML refuses NUL); escaped, it stays one comment line.
    notCarried.push(...exporter.watchdogsNotCarried(rigId)
      .map((reason) => `# Not carried: watchdogs: ${escapeControlChars(reason)}.\n`));
    if (isPodAware) notCarried.push(...exporter.seatStartupTextNotCarried(rigId)
      .map(seat => `# Not carried: ${JSON.stringify(seat)}'s seat-specific startup text; inspect it before importing.\n`));
    const memberStartupOmissions = isPodAware ? exporter.memberStartupNotCarried(rigId)
      .map(({ logicalId, reason }) => `# Member startup not carried for ${JSON.stringify(logicalId)} (${reason}); inspect the source before importing.\n`) : [];
    const yaml = notCarried.join("") + memberStartupOmissions.join("") + serialized;
    const startupLayers = rigRepo.getRigStartupLayers(rigId);
    const headers: Record<string, string> = { "Content-Type": "text/yaml", ...exportWarnings(exporter, rigId, isPodAware) };
    if (startupLayers?.root) {
      headers["X-Rig-Root"] = encodeURIComponent(startupLayers.root);
    }
    return new Response(yaml, {
      status: 200,
      headers,
    });
  } catch (err) {
    if (err instanceof RigNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    if (err instanceof ExportRefusedError) {
      return c.json({ error: err.message, code: "export_refused" }, 409);
    }
    return c.json({ error: "Export failed" }, 500);
  }
}

// GET /api/rigs/:rigId/spec.json -> JSON
export function handleExportJson(c: Context): Response {
  const rigId = c.req.param("rigId")!;
  const { exporter } = getDeps(c);

  try {
    const spec = exporter.exportRig(rigId);
    return c.json(spec, 200, exportWarnings(exporter, rigId, "pods" in spec));
  } catch (err) {
    if (err instanceof RigNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    if (err instanceof ExportRefusedError) {
      return c.json({ error: err.message, code: "export_refused" }, 409);
    }
    return c.json({ error: "Export failed" }, 500);
  }
}

// POST /api/rigs/import -> instantiate from YAML
rigspecImportRoutes.post("/", async (c) => {
  const header = c.req.header("X-OpenRig-Operation-Id");
  if (!validOperationId(header)) return c.json({ error: "Invalid X-OpenRig-Operation-Id" }, 400);
  const { instantiator, podInstantiator, rigRepo } = getDeps(c);
  const body = await c.req.text();
  const policy = teamLifecyclePolicyResponse(c, "start", null);
  if (policy) return policy;

  let raw: unknown;
  try {
    raw = RigSpecCodec.parse(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: message, errors: [message] }, 400);
  }

  const isPodAware = raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).pods);
  const rigRootHeader = c.req.header("X-Rig-Root") ?? null;
  const cwdHeader = c.req.header("X-Cwd-Override") ?? null;

  if (isPodAware) {
    const rigRoot = rigRootHeader;
    if (!rigRoot) return c.json({ error: "X-Rig-Root header required for pod-aware specs", code: "missing_rig_root" }, 400);
    const cwdOverride = cwdHeader ?? undefined;
    const operation = reserveOperation(rigRepo.db, header, "rig.import", [], body, [rigRootHeader, cwdHeader]);
    if (operation.state === "conflict") return c.json({ code: "operation_id_conflict" }, 409);
    if (operation.state === "replay") return c.json({ replayed: true, operation: operation.operation }, 200);

    const outcome = await podInstantiator.instantiate(body, rigRoot, { cwdOverride,
      ...(operation.state === "fresh" ? { recordCreated: operation.recordCreated } : {}) });
    if (!outcome.ok) {
      const status = outcome.code === "validation_failed" ? 400
        : outcome.code === "preflight_failed" ? 409
        : outcome.code === "cycle_error" ? 400
        // S5b final-fix F1: the running-name guard refusal is a conflict on the
        // direct instantiation route too — never a 500 (map consistency).
        : outcome.code === "rig_name_running" ? 409
        // #141: an import refused because a same-name rig could not be confirmed stopped.
        : outcome.code === "generation_unconfirmed" ? 409
        // A Compose project conflict is an actionable request conflict, not a server failure.
        : outcome.code === "compose_project_conflict" ? 409
        : 500;
      const body = outcome.code === "rig_name_running" || outcome.code === "generation_unconfirmed" || outcome.code === "compose_project_conflict"
        ? { ...outcome, error: outcome.message }
        : outcome;
      return c.json(operation.state === "fresh" ? { ...body, operation: operation.read() } : body, status);
    }
    return c.json(operation.state === "fresh" ? { ...outcome.result, operation: operation.read() } : outcome.result, 201);
  }

  // Legacy path
  let spec;
  try {
    spec = LegacyRigSpecSchema.normalize(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: message, errors: [message] }, 400);
  }

  const operation = reserveOperation(rigRepo.db, header, "rig.import", [], body, [rigRootHeader, cwdHeader]);
  if (operation.state === "conflict") return c.json({ code: "operation_id_conflict" }, 409);
  if (operation.state === "replay") return c.json({ replayed: true, operation: operation.operation }, 200);

  const outcome = await instantiator.instantiate(spec,
    operation.state === "fresh" ? { recordCreated: operation.recordCreated } : undefined);
  if (!outcome.ok) {
    const status = outcome.code === "validation_failed" ? 400
      : outcome.code === "preflight_failed" ? 409
      : outcome.code === "rig_name_running" ? 409
      : 500;
    const body = outcome.code === "rig_name_running"
      ? { ...outcome, error: outcome.message }
      : outcome;
    return c.json(operation.state === "fresh" ? { ...body, operation: operation.read() } : body, status);
  }
  return c.json(operation.state === "fresh" ? { ...outcome.result, operation: operation.read() } : outcome.result, 201);
});

// POST /api/rigs/import/workspace -> apply only a validated workspace declaration
rigspecImportRoutes.post("/workspace", async (c) => {
  const { rigRepo } = getDeps(c);
  const targetRigId = c.req.header("X-Target-Rig-Id");
  if (!targetRigId) {
    return c.json({ ok: false, code: "target_rig_required", error: "X-Target-Rig-Id header required for workspace-only apply" }, 400);
  }

  const body = await c.req.text();
  let raw: unknown;
  try {
    raw = RigSpecCodec.parse(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, code: "validation_failed", errors: [message] }, 400);
  }

  const workspace = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)["workspace"]
    : undefined;
  if (workspace === undefined || workspace === null) {
    return c.json({ ok: false, code: "workspace_required", errors: ["workspace: required for workspace-only apply"] }, 400);
  }

  const validation = RigSpecSchema.validateWorkspace(workspace);
  if (!validation.valid) {
    return c.json({ ok: false, code: "validation_failed", errors: validation.errors }, 400);
  }

  const normalizedWorkspace = RigSpecSchema.normalizeWorkspace(workspace)!;
  if (!rigRepo.getRig(targetRigId)) {
    return c.json({ ok: false, code: "target_rig_not_found", error: `Rig not found: ${targetRigId}` }, 404);
  }

  const current = rigRepo.getRigWorkspace(targetRigId);
  const changed = JSON.stringify(current) !== JSON.stringify(normalizedWorkspace);
  if (changed) rigRepo.setRigWorkspace(targetRigId, normalizedWorkspace);

  return c.json({ rigId: targetRigId, changed, workspace: normalizedWorkspace });
});

// POST /api/rigs/import/materialize -> create rig topology without launching
rigspecImportRoutes.post("/materialize", async (c) => {
  const header = c.req.header("X-OpenRig-Operation-Id");
  if (!validOperationId(header)) return c.json({ error: "Invalid X-OpenRig-Operation-Id" }, 400);
  const { podInstantiator, rigRepo } = getDeps(c);
  const body = await c.req.text();

  let raw: unknown;
  try {
    raw = RigSpecCodec.parse(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: message, errors: [message] }, 400);
  }

  const isPodAware = raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).pods);
  if (!isPodAware) {
    return c.json({ error: "materialize-only requires a pod-aware RigSpec", code: "pod_aware_required" }, 400);
  }

  const rigRoot = c.req.header("X-Rig-Root");
  if (!rigRoot) return c.json({ error: "X-Rig-Root header required for pod-aware specs", code: "missing_rig_root" }, 400);

  const targetRigId = c.req.header("X-Target-Rig-Id") ?? undefined;
  const cwdOverride = c.req.header("X-Cwd-Override") ?? undefined;
  const operation = reserveOperation(rigRepo.db, header, "rig.materialize", targetRigId ? [targetRigId] : [],
    body, [rigRoot, cwdOverride ?? null]);
  if (operation.state === "conflict") return c.json({ code: "operation_id_conflict" }, 409);
  if (operation.state === "replay") return c.json({ replayed: true, operation: operation.operation }, 200);
  const outcome = await podInstantiator.materialize(body, rigRoot, { targetRigId, cwdOverride,
    ...(operation.state === "fresh" ? { recordCreated: operation.recordCreated } : {}) });
  if (!outcome.ok) {
    const status = outcome.code === "validation_failed" ? 400
      : outcome.code === "preflight_failed" ? 409
      : outcome.code === "target_rig_not_found" ? 404
      : outcome.code === "materialize_conflict" ? 409
      : outcome.code === "rig_name_running" ? 409
      : 500;
    const body = outcome.code === "rig_name_running"
      ? { ...outcome, error: outcome.message }
      : outcome;
    return c.json(operation.state === "fresh" ? { ...body, operation: operation.read() } : body, status);
  }
  return c.json(operation.state === "fresh" ? { ...outcome.result, operation: operation.read() } : outcome.result, 201);
});

// POST /api/rigs/import/validate -> validate only (auto-detects format)
rigspecImportRoutes.post("/validate", async (c) => {
  const body = await c.req.text();
  try {
    return c.json(validateRigSpecImport(body));
  } catch (err) {
    if (!(err instanceof RigSpecParseError)) throw err;
    return c.json({ valid: false, errors: [err.message] }, 400);
  }
});

// POST /api/rigs/import/preflight -> validate + preflight (auto-detects format)
rigspecImportRoutes.post("/preflight", async (c) => {
  const { preflight, podInstantiator } = getDeps(c);
  const body = await c.req.text();

  let raw: unknown;
  try {
    raw = RigSpecCodec.parse(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ valid: false, errors: [message] }, 400);
  }

  const isPodAware = raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).pods);
  if (isPodAware) {
    const rigRoot = c.req.header("X-Rig-Root");
    if (!rigRoot) return c.json({ ready: false, errors: ["X-Rig-Root header required for pod-aware specs"], warnings: [] }, 400);
    const cwdOverride = c.req.header("X-Cwd-Override") ?? undefined;
    const fsOps = { readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) };
    const exec = (cmd: string) => execRuntimeProbe("rigspec.import.preflight", cmd, { cwd: runtimeVersionProbeCwd(cmd) });
    const result = await rigPreflight({
      rigSpecYaml: body,
      rigRoot,
      cwdOverride,
      fsOps,
      skillsRoot: podInstantiator.resolveSkillsRoot?.(),
      exec,
    });
    return c.json(result);
  }

  // Legacy
  let spec;
  try {
    spec = LegacyRigSpecSchema.normalize(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ valid: false, errors: [message] }, 400);
  }

  const result = await preflight.check(spec);
  return c.json(result);
});

function escapeControlChars(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) =>
    c === "\n" ? "\\n" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
