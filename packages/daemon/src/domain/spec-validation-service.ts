import { createHash } from "node:crypto";
import path from "node:path";
import { parseAgentSpec, validateAgentSpec, normalizeAgentSpec } from "./agent-manifest.js";
import { resolveImports, type AgentResolverFsOps } from "./agent-resolver.js";
import { RigSpecCodec } from "./rigspec-codec.js";
import { LegacyRigSpecSchema, RigSpecSchema } from "./rigspec-schema.js";
import { computeLaunchOrder, computePodLaunchOrder } from "./launch-order.js";
import type { ValidationResult } from "./types.js";

/** Only parser failures are client input errors; validator exceptions remain internal failures. */
export class RigSpecParseError extends Error {}

/** The launch-dependency cycle a schema-valid spec would still make launch refuse, or null when
 *  the spec's delegates_to / spawned_by edges are acyclic. Runs the same sort launch runs, on the
 *  normalized spec, so validate reports the cycle before install or launch does. */
function launchCycleError(raw: Record<string, unknown>, isPodAware: boolean): string | null {
  try {
    if (isPodAware) {
      computePodLaunchOrder(RigSpecSchema.normalize(raw));
    } else {
      const spec = LegacyRigSpecSchema.normalize(raw);
      computeLaunchOrder(spec.nodes.map((n) => n.id), spec.edges);
    }
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

/** Shared CLI/import validation with a distinct parser-error boundary. */
export function validateRigSpecImport(yaml: string): ValidationResult {
  let raw: unknown;
  try {
    raw = RigSpecCodec.parse(yaml);
  } catch (err) {
    throw new RigSpecParseError(err instanceof Error ? err.message : String(err), { cause: err });
  }
  const isPodAware = Boolean(raw) && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).pods);
  const validation = isPodAware ? RigSpecSchema.validate(raw) : LegacyRigSpecSchema.validate(raw);
  if (!validation.valid) return validation;
  const cycle = launchCycleError(raw as Record<string, unknown>, isPodAware);
  return cycle === null ? validation : { ...validation, valid: false, errors: [cycle] };
}

export interface AgentSpecValidationResult {
  valid: boolean | null;
  errors: string[];
  advisories?: string[];
  resolution?: "not_resolvable" | "unknown";
}

/** Check structure, then resolve a wrapper with the same resolver launch uses.
 * The submitted YAML is authoritative; relative refs use its source directory.
 * This is read-only and does not attempt a member's runtime/profile launch.
 */
export function validateAgentSpecFromYaml(
  yaml: string,
  context?: { sourcePath: string; fsOps: AgentResolverFsOps },
): AgentSpecValidationResult {
  let raw: Record<string, unknown>;
  let validation: ValidationResult;
  try {
    raw = parseAgentSpec(yaml);
    validation = validateAgentSpec(raw);
  } catch (err) {
    return { valid: false, errors: ["Parse error: " + (err as Error).message] };
  }
  if (!validation.valid || !raw["wraps"]) return validation;
  const report = (resolution: "not_resolvable" | "unknown", errors: string[]): AgentSpecValidationResult => ({
    ...validation, valid: resolution === "unknown" ? null : false, resolution, errors,
  });
  if (!context || !path.isAbsolute(context.sourcePath)) {
    return report("unknown", ["Cannot check wraps without the agent spec's absolute source path. Use rig agent validate <path> on a file accessible to the daemon."]);
  }
  // A read error is uncertainty, even when the resolver returns it as a parse/import error.
  let unreadable = false;
  const observe = <T>(read: () => T): T => {
    try { return read(); } catch (err) { unreadable = true; throw err; }
  };
  try {
    const resolved = resolveImports({
      spec: normalizeAgentSpec(raw),
      sourcePath: path.dirname(context.sourcePath),
      hash: createHash("sha256").update(yaml).digest("hex"),
    }, {
      exists: (file) => observe(() => context.fsOps.exists(file)),
      readFile: (file) => observe(() => context.fsOps.readFile(file)),
    });
    if (resolved.ok) return validation;
    return report(unreadable ? "unknown" : "not_resolvable",
      resolved.code === "validation_failed" ? resolved.errors : [resolved.error]);
  } catch (err) {
    return report("unknown", ["Cannot check wraps: " + (err instanceof Error ? err.message : String(err))]);
  }
}

/**
 * Validate a pod-aware RigSpec from raw YAML text.
 * No filesystem access, no side effects.
 * @param yaml - raw rig.yaml content
 * @returns validation result
 */
export function validateRigSpecFromYaml(yaml: string): { valid: boolean; errors: string[] } {
  try {
    const raw = RigSpecCodec.parse(yaml);
    return RigSpecSchema.validate(raw);
  } catch (err) {
    return { valid: false, errors: [`Parse error: ${(err as Error).message}`] };
  }
}
