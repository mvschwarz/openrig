// PL-004 Phase D: workflow spec cache (read-through from markdown/YAML
// to SQLite workflow_specs).
//
// Workflow specs are workspace-surface (markdown/YAML files on disk;
// human-authored). Daemon reads them lazily and caches in
// workflow_specs for fast lookup. Cache invalidation: source_hash on
// the spec file content; on next read, if the hash differs, re-cache.
//
// Workspace-surface reconciliation contract (per PRD § Workspace-
// surface reconciliation): valid operator edits to spec files win
// at next read; the cache is never the source of truth.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type Database from "better-sqlite3";
import { ulid } from "ulid";
import { parse as parseYaml } from "yaml";
import type { StartedWorkflowSpec, WorkflowAcceptanceSpec, WorkflowSpec, WorkflowSpecRow } from "./workflow-types.js";
import { WORKFLOW_AGENT_HARNESSES, WORKFLOW_EXIT_KINDS, WORKFLOW_NEXT_OWNER_MODES } from "./workflow-types.js";
import { bindSpecToRig } from "./workflow-rig-placeholder.js";

interface SpecRow {
  spec_id: string;
  name: string;
  version: string;
  purpose: string | null;
  target_rig: string | null;
  roles_json: string;
  steps_json: string;
  coordination_terminal_turn_rule: string;
  source_path: string;
  source_hash: string;
  cached_at: string;
  /** Migration 040 diagnostic columns; absent in legacy schema fixtures. */
  status?: string;
  error_message?: string | null;
  /**
   * OPR.0.4.6.WF1 (migration 050): the FULL parsed spec. NULL on
   * legacy rows (pre-050 cache writes) — those degrade to the
   * column-only reconstruction and self-heal on next readThrough.
   */
  spec_json?: string | null;
}

/** Defensive column probe (the detectQueueColumn house pattern) —
 *  older test fixtures bypass the canonical migration list, so
 *  spec_json (migration 050) may be absent. */
function detectSpecColumn(db: Database.Database, columnName: string): boolean {
  try {
    return db
      .prepare("PRAGMA table_info(workflow_specs)")
      .all()
      .some((row) => (row as { name?: string }).name === columnName);
  } catch {
    return false;
  }
}

/** #2607: whether two source paths name one file: the same string, or the same real path (a symlinked or relative form
 *  of it). A path that no longer exists compares by its resolved form. */
function sameSourceFile(a: string, b: string): boolean {
  if (a === b) return true;
  const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  return real(a) === real(b);
}

export class WorkflowSpecError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkflowSpecError";
  }
}

interface FailedSpecRead {
  sourceHash: string;
  cachedAt: string;
}

// Keep capture evidence out of the original exception and out of process-global path state. The scanner can retrieve it
// while handling this exact parse error, then persist it in the diagnostic row; WeakMap lifetime follows the exception.
const failedSpecReads = new WeakMap<object, FailedSpecRead>();

export function getFailedSpecRead(error: unknown): FailedSpecRead | null {
  if ((typeof error !== "object" || error === null) && typeof error !== "function") return null;
  return failedSpecReads.get(error as object) ?? null;
}

/**
 * OPR.0.4.6.WF1 FR-7 — THE closed keysets, EXPORTED as named
 * constants: parseWorkflowSpec is the ONLY seam that sees raw keys
 * (the validator operates on the typed spec and can never see dropped
 * keys), so unknown-key rejection lands here — and WF-2's new fields
 * (next_hop.on / harness / host / gate) EXTEND these constants rather
 * than re-plumbing the parser.
 */
export const WORKFLOW_TOP_LEVEL_KEYS = [
  "id",
  "version",
  "objective",
  "target",
  "entry",
  "roles",
  "steps",
  "invariants",
  "closure",
  "loop_guards",
  // OPR.0.4.6.WF5 FR-2: the maturity dial's spec-declared routing surface.
  "exception_routing",
  "coordination_terminal_turn_rule",
  "context_refs",
  "next_owner",
] as const;
export const WORKFLOW_STEP_KEYS = [
  "id",
  "label",
  "actor_role",
  "objective",
  "allowed_exits",
  "re_present_after_seconds",
  "re_present_max_seconds",
  "next_hop",
  // OPR.0.4.6.WF2: `gates` is deliberately NOT in this list — it is
  // REMOVED with a specific migration error (checked before the
  // unknown-key sweep so authors get the what/why/fix, not a generic
  // unknown-key rejection).
  "harness",
  "host",
  "gate",
  "depends_on",
  "acceptance",
  "next_owner",
] as const;
/** A spec row with `{rig}` targets resolved against `boundRig`. */
export function bindRowToRig(row: WorkflowSpecRow, boundRig: string | null, boundPod: string | null = null): WorkflowSpecRow {
  const spec = bindSpecToRig(row.spec, boundRig, boundPod);
  return spec === row.spec ? row : { ...row, spec };
}

export const WORKFLOW_ROLE_KEYS = ["skill_refs", "preferred_targets"] as const;
export const WORKFLOW_NEXT_HOP_KEYS = ["mode", "suggested_roles", "on"] as const;
export const WORKFLOW_GATE_KEYS = ["target", "summary", "evidence_ref"] as const;
export const WORKFLOW_ACCEPTANCE_KEYS = ["candidate", "verdicts", "evidence_ref", "proof_subject"] as const;
export const WORKFLOW_TARGET_KEYS = ["rig"] as const;
export const WORKFLOW_ENTRY_KEYS = ["role"] as const;
export const WORKFLOW_INVARIANTS_KEYS = [
  "continuation_required",
  "allowed_exits",
  "preserve_lineage",
  "closure_required",
] as const;
export const WORKFLOW_CLOSURE_KEYS = ["success", "degraded", "failed"] as const;
export const WORKFLOW_LOOP_GUARDS_KEYS = ["max_hops", "spawn_budget"] as const;
/** OPR.0.4.6.WF5 FR-2: the dial grammar keyset (WF-2 strictness rail —
 *  unknown keys reject loud naming this set). */
export const WORKFLOW_EXCEPTION_ROUTING_KEYS = [
  "default",
  "orchestrator_role",
  "classes",
] as const;

/** FR-7: reject unknown keys loud (what/why/fix) instead of the
 *  pre-0.4.6 silent drop. Applied only to object-shaped nodes; shape
 *  errors on non-objects stay the concern of the existing checks. */
function rejectUnknownKeys(
  node: unknown,
  allowed: readonly string[],
  path: string,
  sourcePath: string,
): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  for (const key of Object.keys(node as Record<string, unknown>)) {
    if (!allowed.includes(key)) {
      throw new WorkflowSpecError(
        "spec_unknown_key",
        `workflow spec at ${sourcePath}: unknown key "${key}" at ${path}. Allowed keys: [${allowed.join(", ")}]. Unknown keys were silently DROPPED before 0.4.6 (the spec looked accepted while the field did nothing); they now fail loud — remove the key or fix its spelling.`,
        { sourcePath, path, key, allowed: [...allowed] },
      );
    }
  }
}

/** The shared acceptance contract for standalone, profile/mission and slice-authored steps. */
export function assertAcceptanceFields(value: unknown, field: string, sourcePath: string, options: { allowExtraKeys?: boolean } = {}): asserts value is WorkflowAcceptanceSpec {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WorkflowSpecError(
      "spec_field_invalid",
      `workflow spec at ${sourcePath}: ${field} must be a mapping with candidate, verdicts, and evidence_ref.`,
      { sourcePath, path: field },
    );
  }
  if (!options.allowExtraKeys) rejectUnknownKeys(value, WORKFLOW_ACCEPTANCE_KEYS, field, sourcePath);
  const acceptance = value as Record<string, unknown>;
  if (typeof acceptance.candidate !== "string" || acceptance.candidate.length === 0) {
    throw new WorkflowSpecError("spec_field_missing", `workflow spec at ${sourcePath}: ${field}.candidate is required.`, { sourcePath, field: `${field}.candidate` });
  }
  if (!Array.isArray(acceptance.verdicts) || acceptance.verdicts.length === 0 || acceptance.verdicts.some((value) => typeof value !== "string" || value.length === 0)) {
    throw new WorkflowSpecError("spec_field_invalid", `workflow spec at ${sourcePath}: ${field}.verdicts must be a non-empty list of verdict strings.`, { sourcePath, field: `${field}.verdicts` });
  }
  if (typeof acceptance.evidence_ref !== "string" || acceptance.evidence_ref.length === 0) {
    throw new WorkflowSpecError("spec_field_missing", `workflow spec at ${sourcePath}: ${field}.evidence_ref is required.`, { sourcePath, field: `${field}.evidence_ref` });
  }
  if (acceptance.proof_subject !== undefined) {
    const subject = acceptance.proof_subject;
    const subjectField = `${field}.proof_subject`;
    if (!subject || typeof subject !== "object" || Array.isArray(subject))
      throw new WorkflowSpecError("spec_field_invalid", `${subjectField} must be a mapping with ref and optional scope.`, { sourcePath, field: subjectField });
    rejectUnknownKeys(subject, ["ref", "scope"], subjectField, sourcePath);
    const proofSubject = subject as Record<string, unknown>;
    if (typeof proofSubject.ref !== "string" || !proofSubject.ref.trim() || (proofSubject.scope !== undefined && (typeof proofSubject.scope !== "string" || !proofSubject.scope.trim())))
      throw new WorkflowSpecError("spec_field_invalid", `${subjectField} needs a non-empty ref and, when supplied, scope.`, { sourcePath, field: subjectField });
  }
}

/**
 * Parse a workflow spec from raw YAML content. The POC fixture shape
 * wraps everything under a top-level `workflow:` key:
 *
 *   workflow:
 *     id: ...
 *     version: ...
 *     roles: { ... }
 *     steps: [ ... ]
 *
 * Returns the parsed spec or throws WorkflowSpecError on malformed
 * YAML / missing required fields. FR-7: unknown keys at every level
 * are rejected loud against the exported closed keysets above.
 */
export function parseWorkflowSpec(rawYaml: string, sourcePath: string): WorkflowSpec {
  let parsed: unknown;
  try {
    parsed = parseYaml(rawYaml);
  } catch (err) {
    throw new WorkflowSpecError(
      "spec_yaml_invalid",
      `workflow spec at ${sourcePath} could not be parsed as YAML: ${err instanceof Error ? err.message : err}`,
      { sourcePath },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorkflowSpecError(
      "spec_shape_invalid",
      `workflow spec at ${sourcePath} must be a YAML mapping with a top-level 'workflow:' key`,
      { sourcePath },
    );
  }
  const root = parsed as Record<string, unknown>;
  const wf = root.workflow as Record<string, unknown> | undefined;
  if (!wf || typeof wf !== "object" || Array.isArray(wf)) {
    throw new WorkflowSpecError(
      "spec_shape_invalid",
      `workflow spec at ${sourcePath} is missing the top-level 'workflow:' key`,
      { sourcePath },
    );
  }
  if (typeof wf.id !== "string" || wf.id.length === 0) {
    throw new WorkflowSpecError(
      "spec_field_missing",
      `workflow spec at ${sourcePath} is missing required field workflow.id`,
      { sourcePath, field: "workflow.id" },
    );
  }
  if (wf.version === undefined || wf.version === null) {
    throw new WorkflowSpecError(
      "spec_field_missing",
      `workflow spec at ${sourcePath} is missing required field workflow.version`,
      { sourcePath, field: "workflow.version" },
    );
  }
  if (!Array.isArray(wf.steps) || wf.steps.length === 0) {
    throw new WorkflowSpecError(
      "spec_field_missing",
      `workflow spec at ${sourcePath} requires at least one step in workflow.steps[]`,
      { sourcePath, field: "workflow.steps" },
    );
  }
  if (!wf.roles || typeof wf.roles !== "object" || Array.isArray(wf.roles)) {
    throw new WorkflowSpecError(
      "spec_field_missing",
      `workflow spec at ${sourcePath} requires a workflow.roles mapping`,
      { sourcePath, field: "workflow.roles" },
    );
  }

  // FR-7: strict unknown-key rejection at every level — INCLUDING the
  // document root (guard blocker 2 recipe): only `workflow:` may sit
  // at the YAML root; a stray root sibling was silently ignored.
  rejectUnknownKeys(root, ["workflow"], "(document root)", sourcePath);
  rejectUnknownKeys(wf, WORKFLOW_TOP_LEVEL_KEYS, "workflow", sourcePath);
  assertNextOwnerMode(wf.next_owner, "workflow.next_owner", sourcePath);

  // FR-6/FR-7 (guard blocker 2): loop_guards SHAPE validation at the
  // raw seam. A nonnumeric max_hops would sanction a cycle at
  // validation while the runtime comparison coerces to NaN and never
  // trips — reopening the unbounded-loop class. Reject loud here, the
  // only place that sees the raw value.
  if (wf.loop_guards && typeof wf.loop_guards === "object" && !Array.isArray(wf.loop_guards)) {
    const lg = wf.loop_guards as Record<string, unknown>;
    // Normalize YAML `key: null` to ABSENT — a null that survived into
    // the typed spec would coerce to 0 in the projection comparison
    // and trip every first handoff.
    if (lg.max_hops === null) delete lg.max_hops;
    if (lg.spawn_budget === null) delete lg.spawn_budget;
    if (lg.max_hops !== undefined) {
      if (typeof lg.max_hops !== "number" || !Number.isInteger(lg.max_hops) || lg.max_hops < 1) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.loop_guards.max_hops must be an integer >= 1 (got ${JSON.stringify(lg.max_hops)}). A non-numeric or non-positive guard can never trip at projection, so it cannot sanction a cycle — fix the value or remove the key.`,
          { sourcePath, field: "workflow.loop_guards.max_hops", value: lg.max_hops },
        );
      }
    }
    if (lg.spawn_budget !== undefined) {
      if (typeof lg.spawn_budget !== "number" || !Number.isInteger(lg.spawn_budget) || lg.spawn_budget < 0) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.loop_guards.spawn_budget must be an integer >= 0 (got ${JSON.stringify(lg.spawn_budget)}).`,
          { sourcePath, field: "workflow.loop_guards.spawn_budget", value: lg.spawn_budget },
        );
      }
    }
  }
  // OPR.0.4.6.WF5 FR-2: the dial grammar at the raw seam. Positions are
  // the closed value space; classes keys are the closed FR-1 class set
  // MINUS human_gate_trip (intrinsically human-only — a config line
  // claiming otherwise would silently lie, so it rejects loud).
  if (wf.exception_routing !== undefined) {
    const er = wf.exception_routing;
    if (!er || typeof er !== "object" || Array.isArray(er)) {
      throw new WorkflowSpecError(
        "spec_field_invalid",
        `workflow spec at ${sourcePath}: workflow.exception_routing must be a mapping (got ${JSON.stringify(er)}). Declare default / orchestrator_role / classes, or remove the key for the host-default → orchestrator-first chain.`,
        { sourcePath, field: "workflow.exception_routing" },
      );
    }
    rejectUnknownKeys(er, WORKFLOW_EXCEPTION_ROUTING_KEYS, "workflow.exception_routing", sourcePath);
    const erm = er as Record<string, unknown>;
    const validPosition = (v: unknown): boolean => v === "orchestrator" || v === "human_only";
    if (erm.default !== undefined && !validPosition(erm.default)) {
      throw new WorkflowSpecError(
        "spec_field_invalid",
        `workflow spec at ${sourcePath}: workflow.exception_routing.default must be "orchestrator" or "human_only" (got ${JSON.stringify(erm.default)}).`,
        { sourcePath, field: "workflow.exception_routing.default", value: erm.default },
      );
    }
    if (erm.orchestrator_role !== undefined && (typeof erm.orchestrator_role !== "string" || erm.orchestrator_role.length === 0)) {
      throw new WorkflowSpecError(
        "spec_field_invalid",
        `workflow spec at ${sourcePath}: workflow.exception_routing.orchestrator_role must be a non-empty declared role name (got ${JSON.stringify(erm.orchestrator_role)}). Role EXISTENCE is the validator's graph check.`,
        { sourcePath, field: "workflow.exception_routing.orchestrator_role", value: erm.orchestrator_role },
      );
    }
    if (erm.classes !== undefined) {
      const cls = erm.classes;
      if (!cls || typeof cls !== "object" || Array.isArray(cls)) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.exception_routing.classes must be a mapping of exception class → position (got ${JSON.stringify(cls)}).`,
          { sourcePath, field: "workflow.exception_routing.classes" },
        );
      }
      for (const [k, v] of Object.entries(cls as Record<string, unknown>)) {
        if (k === "human_gate_trip") {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.exception_routing.classes.human_gate_trip is not configurable — a human gate is intrinsically human-only (the human decision IS the exception); the dial cannot re-point it. Remove the line.`,
            { sourcePath, field: "workflow.exception_routing.classes.human_gate_trip" },
          );
        }
        if (k !== "unmapped_failed" && k !== "stuck_overdue") {
          throw new WorkflowSpecError(
            "spec_unknown_key",
            `workflow spec at ${sourcePath}: workflow.exception_routing.classes.${k} is not a known exception class. Allowed: unmapped_failed, stuck_overdue.`,
            { sourcePath, field: `workflow.exception_routing.classes.${k}` },
          );
        }
        if (!validPosition(v)) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.exception_routing.classes.${k} must be "orchestrator" or "human_only" (got ${JSON.stringify(v)}).`,
            { sourcePath, field: `workflow.exception_routing.classes.${k}`, value: v },
          );
        }
      }
    }
  }
  rejectUnknownKeys(wf.target, WORKFLOW_TARGET_KEYS, "workflow.target", sourcePath);
  rejectUnknownKeys(wf.entry, WORKFLOW_ENTRY_KEYS, "workflow.entry", sourcePath);
  rejectUnknownKeys(
    wf.invariants,
    WORKFLOW_INVARIANTS_KEYS,
    "workflow.invariants",
    sourcePath,
  );
  rejectUnknownKeys(wf.closure, WORKFLOW_CLOSURE_KEYS, "workflow.closure", sourcePath);
  rejectUnknownKeys(
    wf.loop_guards,
    WORKFLOW_LOOP_GUARDS_KEYS,
    "workflow.loop_guards",
    sourcePath,
  );
  for (const [roleName, role] of Object.entries(
    wf.roles as Record<string, unknown>,
  )) {
    rejectUnknownKeys(role, WORKFLOW_ROLE_KEYS, `workflow.roles.${roleName}`, sourcePath);
  }
  if (wf.context_refs !== undefined && (!Array.isArray(wf.context_refs) || wf.context_refs.some((ref) => typeof ref !== "string" || !ref.trim()))) {
    throw new WorkflowSpecError("spec_field_invalid", `workflow spec at ${sourcePath}: context_refs must be non-empty string addresses.`);
  }
  (wf.steps as unknown[]).forEach((step, idx) => {
    if (step && typeof step === "object" && !Array.isArray(step)) {
      const s = step as Record<string, unknown>;
      if (
        s.re_present_after_seconds !== undefined &&
        (!Number.isInteger(s.re_present_after_seconds) || (s.re_present_after_seconds as number) <= 0)
      ) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.steps[${idx}].re_present_after_seconds must be a positive integer (got ${JSON.stringify(s.re_present_after_seconds)}). It is the one-shot delay before an intentionally waiting packet is shown to its owner again.`,
          { sourcePath, path: `workflow.steps[${idx}].re_present_after_seconds` },
        );
      }
      if (s.re_present_max_seconds !== undefined && (
        !Number.isInteger(s.re_present_max_seconds) ||
        s.re_present_after_seconds === undefined ||
        (s.re_present_max_seconds as number) < (s.re_present_after_seconds as number)
      )) {
        throw new WorkflowSpecError("spec_field_invalid", `workflow spec at ${sourcePath}: re_present_max_seconds requires re_present_after_seconds and must be an integer at least as large as that initial delay.`);
      }
      // OPR.0.4.6.WF2 FR-5: the legacy `gates: [...]` string list is
      // REMOVED at parse — checked BEFORE the unknown-key sweep so the
      // author gets the specific migration recipe, not a generic
      // rejection. Safe for pinned in-flight instances by FR-6
      // versioning honesty (they complete un-failed; re-validation of
      // the FILE teaches the new shape).
      if (s.gates !== undefined) {
        throw new WorkflowSpecError(
          "spec_gates_removed",
          `workflow spec at ${sourcePath}: workflow.steps[${idx}].gates is removed in 0.4.6. The string list could not carry a target/summary/evidence without becoming a magic-string mini-grammar, and it was never enforced. Declare the structured step-level gate instead:\n  gate:\n    target: <human seat session or declared role name>\n    summary: <plain-language ask>          # required for a human target\n    evidence_ref: <durable artifact path>  # required for a human target`,
          { sourcePath, path: `workflow.steps[${idx}].gates` },
        );
      }
      // OPR.0.4.6.WF2 FR-4: `next_hop.mode: prefer` is REMOVED — it
      // never had distinct behavior (identical to omitting mode), the
      // inert third state dies. Specific migration error before the
      // shape checks below.
      const nh = s.next_hop as Record<string, unknown> | undefined;
      if (nh && typeof nh === "object" && !Array.isArray(nh) && nh.mode === "prefer") {
        throw new WorkflowSpecError(
          "spec_prefer_mode_removed",
          `workflow spec at ${sourcePath}: workflow.steps[${idx}].next_hop.mode "prefer" is removed in 0.4.6. It never had distinct behavior — routing treated it identically to omitting mode. Delete the mode line (same routing), or use "require" (route ONLY via suggested_roles; no declaration-order fallback) / "forbid" (terminal step).`,
          { sourcePath, path: `workflow.steps[${idx}].next_hop.mode` },
        );
      }
    }
    rejectUnknownKeys(step, WORKFLOW_STEP_KEYS, `workflow.steps[${idx}]`, sourcePath);
    if (step && typeof step === "object" && !Array.isArray(step)) {
      const s = step as Record<string, unknown>;
      rejectUnknownKeys(
        s.next_hop,
        WORKFLOW_NEXT_HOP_KEYS,
        `workflow.steps[${idx}].next_hop`,
        sourcePath,
      );
      // OPR.0.4.6.WF2 FR-1: branch-key shape at the raw seam — keys of
      // next_hop.on are the closed exit enum ONLY (BR-1); values are
      // non-empty step-id strings (target EXISTENCE is the validator's
      // graph check).
      const nh = s.next_hop as Record<string, unknown> | undefined;
      const on = nh?.on;
      if (on !== undefined) {
        if (!on || typeof on !== "object" || Array.isArray(on)) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${idx}].next_hop.on must be a mapping of recorded exit → step id (got ${JSON.stringify(on)}).`,
            { sourcePath, path: `workflow.steps[${idx}].next_hop.on` },
          );
        }
        for (const [exitKey, target] of Object.entries(on as Record<string, unknown>)) {
          if (!(WORKFLOW_EXIT_KINDS as readonly string[]).includes(exitKey)) {
            throw new WorkflowSpecError(
              "spec_branch_key_invalid",
              `workflow spec at ${sourcePath}: workflow.steps[${idx}].next_hop.on key "${exitKey}" is not a recorded exit. Branch keys are the closed exit enum ONLY: [${WORKFLOW_EXIT_KINDS.join(", ")}] — branching on anything else (free text, identity, evidence JSON) is deliberately unsupported (branch purity).`,
              { sourcePath, path: `workflow.steps[${idx}].next_hop.on.${exitKey}`, allowed: [...WORKFLOW_EXIT_KINDS] },
            );
          }
          if (typeof target !== "string" || target.length === 0) {
            throw new WorkflowSpecError(
              "spec_field_invalid",
              `workflow spec at ${sourcePath}: workflow.steps[${idx}].next_hop.on.${exitKey} must be a step id string (got ${JSON.stringify(target)}).`,
              { sourcePath, path: `workflow.steps[${idx}].next_hop.on.${exitKey}` },
            );
          }
        }
      }
      // OPR.0.4.6.WF2 FR-2: harness value space at the raw seam —
      // agent harnesses only; `terminal` gets the specific teaching
      // error (it is a real runtime value but not a pinnable one).
      if (s.harness !== undefined) {
        if (
          typeof s.harness !== "string" ||
          !(WORKFLOW_AGENT_HARNESSES as readonly string[]).includes(s.harness)
        ) {
          throw new WorkflowSpecError(
            "spec_harness_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${idx}].harness must be one of the AGENT harnesses [${WORKFLOW_AGENT_HARNESSES.join(", ")}] (got ${JSON.stringify(s.harness)}).${s.harness === "terminal" ? " A terminal node is not an agent harness — a workflow step cannot be pinned to it." : ""} Pi Agent joins the value space in 0.4.7 when its adapter lands.`,
            { sourcePath, path: `workflow.steps[${idx}].harness`, allowed: [...WORKFLOW_AGENT_HARNESSES] },
          );
        }
      }
      assertNextOwnerMode(s.next_owner, `workflow.steps[${idx}].next_owner`, sourcePath);
      // A display name for the step; `id` stays its identity and `objective` its instruction.
      if (s.label !== undefined && (typeof s.label !== "string" || s.label.trim().length === 0)) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.steps[${idx}].label must be a non-empty string when present (got ${JSON.stringify(s.label)}). Remove it to show the step by its id.`,
          { sourcePath, path: `workflow.steps[${idx}].label` },
        );
      }
      // OPR.0.4.6.WF2 FR-3: host pin shape — non-empty string. Registry
      // membership is the validator's check (it sees the registry);
      // the parser only pins the shape.
      if (s.host !== undefined && (typeof s.host !== "string" || s.host.length === 0)) {
        throw new WorkflowSpecError(
          "spec_field_invalid",
          `workflow spec at ${sourcePath}: workflow.steps[${idx}].host must be "local" or a registered host id string (got ${JSON.stringify(s.host)}).`,
          { sourcePath, path: `workflow.steps[${idx}].host` },
        );
      }
      // OPR.0.4.6.WF2 FR-5: gate object shape — closed keyset, singular,
      // target required. Target-kind resolution (human seat vs declared
      // role) is the validator's semantic check.
      if (s.gate !== undefined) {
        if (!s.gate || typeof s.gate !== "object" || Array.isArray(s.gate)) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${idx}].gate must be a mapping with a target (and summary/evidence_ref for human targets). The legacy gates: [...] string list is removed.`,
            { sourcePath, path: `workflow.steps[${idx}].gate` },
          );
        }
        rejectUnknownKeys(s.gate, WORKFLOW_GATE_KEYS, `workflow.steps[${idx}].gate`, sourcePath);
        const g = s.gate as Record<string, unknown>;
        if (typeof g.target !== "string" || g.target.length === 0) {
          throw new WorkflowSpecError(
            "spec_field_missing",
            `workflow spec at ${sourcePath}: workflow.steps[${idx}].gate.target is required — a human seat session or a declared role name.`,
            { sourcePath, field: `workflow.steps[${idx}].gate.target` },
          );
        }
        for (const optional of ["summary", "evidence_ref"] as const) {
          if (g[optional] !== undefined && (typeof g[optional] !== "string" || (g[optional] as string).length === 0)) {
            throw new WorkflowSpecError(
              "spec_field_invalid",
              `workflow spec at ${sourcePath}: workflow.steps[${idx}].gate.${optional} must be a non-empty string when present (got ${JSON.stringify(g[optional])}).`,
              { sourcePath, path: `workflow.steps[${idx}].gate.${optional}` },
            );
          }
        }
      }
      if (s.depends_on !== undefined) {
        if (!Array.isArray(s.depends_on) || s.depends_on.some((value) => typeof value !== "string" || value.length === 0)) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${idx}].depends_on must be a list of non-empty step ids.`,
            { sourcePath, path: `workflow.steps[${idx}].depends_on`, value: s.depends_on },
          );
        }
        if (new Set(s.depends_on).size !== s.depends_on.length) {
          throw new WorkflowSpecError(
            "spec_field_invalid",
            `workflow spec at ${sourcePath}: workflow.steps[${idx}].depends_on contains a duplicate prerequisite.`,
            { sourcePath, path: `workflow.steps[${idx}].depends_on`, value: s.depends_on },
          );
        }
      }
      if (s.acceptance !== undefined) assertAcceptanceFields(s.acceptance, `workflow.steps[${idx}].acceptance`, sourcePath);
    }
  });

  return {
    id: wf.id,
    version: String(wf.version),
    objective: typeof wf.objective === "string" ? wf.objective : undefined,
    context_refs: wf.context_refs as string[] | undefined,
    target: wf.target as WorkflowSpec["target"],
    entry: wf.entry as WorkflowSpec["entry"],
    roles: wf.roles as WorkflowSpec["roles"],
    steps: wf.steps as WorkflowSpec["steps"],
    invariants: wf.invariants as WorkflowSpec["invariants"],
    closure: wf.closure as WorkflowSpec["closure"],
    loop_guards: wf.loop_guards as WorkflowSpec["loop_guards"],
    // OPR.0.4.6.WF5 FR-2: validated above — and COPIED here (the exact
    // WF-1 migration-050 lesson: a validated key dropped at assembly is
    // silently inert; the VM caught this one at first execution).
    exception_routing: wf.exception_routing as WorkflowSpec["exception_routing"],
    coordination_terminal_turn_rule:
      typeof wf.coordination_terminal_turn_rule === "string"
        ? wf.coordination_terminal_turn_rule
        : undefined,
    // Validated above and copied here: a validated top-level key dropped at assembly is silently inert.
    ...(wf.next_owner !== undefined ? { next_owner: wf.next_owner as WorkflowSpec["next_owner"] } : {}),
  };
}

/** `next_owner` (spec or step level): absent, or one of WORKFLOW_NEXT_OWNER_MODES. */
function assertNextOwnerMode(value: unknown, path: string, sourcePath: string): void {
  if (value === undefined) return;
  if (typeof value !== "string" || !(WORKFLOW_NEXT_OWNER_MODES as readonly string[]).includes(value)) {
    throw new WorkflowSpecError(
      "spec_field_invalid",
      `workflow spec at ${sourcePath}: ${path} must be one of [${WORKFLOW_NEXT_OWNER_MODES.join(", ")}] (got ${JSON.stringify(value)}). Remove the key to keep the default owner resolution.`,
      { sourcePath, field: path, value, allowed: [...WORKFLOW_NEXT_OWNER_MODES] },
    );
  }
}

/**
 * #511 — status of a cached version kept only because unfinished work is pinned to it after its
 * source file disappeared. Readable by name and version; excluded from discovery listings.
 */
export const RETAINED_STATUS = "retained";

export class WorkflowSpecCache {
  private readonly hasSpecJsonColumn: boolean;
  private readonly hasDiagnosticColumns: boolean;
  private readonly hasInstanceSpecColumns: boolean;

  constructor(
    private readonly db: Database.Database,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.hasSpecJsonColumn = detectSpecColumn(db, "spec_json");
    this.hasDiagnosticColumns = detectSpecColumn(db, "status") && detectSpecColumn(db, "error_message");
    try {
      this.hasInstanceSpecColumns = db.prepare("PRAGMA table_info(workflow_instances)").all()
        .some((row) => (row as { name?: string }).name === "spec_source_path");
    } catch {
      this.hasInstanceSpecColumns = false;
    }
  }

  /**
   * #2607: before another file takes this id and version's row, keep the unfinished runs started from the row's file on
   * what that file gave them. A file read at a new path with the same bytes after its old path is gone is taken as moved:
   * its runs follow it there, carrying the row's spec with the path. Any other file leaves them the replaced row's spec,
   * the newest their own file gave them (a file moved and edited in one step is treated that way too).
   * The move test is a heuristic: an unrelated copy with the same bytes, read after the old file is gone, also counts as
   * the moved file, and its later edits reach those runs.
   * Runs inside the caller's transaction with the row's replacement; returns what to log once that commits.
   */
  private keepRunsOnTheirFile(existing: SpecRow, sourcePath: string, sourceHash: string): string | null {
    if (!this.hasInstanceSpecColumns || !existing.version || sameSourceFile(existing.source_path, sourcePath)) return null;
    const runs = (this.db
      .prepare(`SELECT instance_id, spec_source_path FROM workflow_instances WHERE workflow_name = ? AND workflow_version = ? AND spec_source_path IS NOT NULL AND status IN ('active', 'waiting', 'failed')`)
      .all(existing.name, existing.version) as Array<{ instance_id: string; spec_source_path: string }>)
      .filter((run) => sameSourceFile(run.spec_source_path, existing.source_path));
    const moved = !existsSync(existing.source_path) && existing.source_hash === sourceHash;
    if (runs.length === 0 || (!moved && !existing.spec_json)) return null;
    const update = moved
      ? this.db.prepare(`UPDATE workflow_instances SET spec_source_path = ?, spec_json = COALESCE(?, spec_json) WHERE instance_id = ?`)
      : this.db.prepare(`UPDATE workflow_instances SET spec_json = ? WHERE instance_id = ?`);
    for (const run of runs) {
      if (moved) update.run(sourcePath, existing.spec_json ?? null, run.instance_id);
      else update.run(existing.spec_json, run.instance_id);
    }
    return moved
      ? `workflow spec ${existing.name}@${existing.version} moved from ${existing.source_path} to ${sourcePath}: ${runs.length} unfinished run(s) follow it there.`
      : `workflow spec ${existing.name}@${existing.version} from ${existing.source_path} was replaced by ${sourcePath}: ${runs.length} unfinished run(s) started from the first file keep the spec it last gave them.`;
  }

  /**
   * #2726: read and parse a workflow spec file without touching the cache.
   * Same file checks and parse errors as readThrough (spec_file_missing,
   * the parser's spec_* errors), but no workflow_specs row is inserted,
   * updated or cleared. `rig workflow validate` reads specs this way, so
   * validating a draft never registers it or replaces a registered
   * name@version; instantiate/run and the workflows-folder scan still go
   * through readThrough and register as before.
   */
  readFromDisk(sourcePath: string): { spec: WorkflowSpec; sourcePath: string; sourceHash: string } {
    const { spec, sourceHash } = readSpecFile(sourcePath);
    return {
      // Same default readThrough stores in the row's column and returns.
      spec: { ...spec, coordination_terminal_turn_rule: spec.coordination_terminal_turn_rule ?? "hot_potato" },
      sourcePath,
      sourceHash,
    };
  }

  /**
   * Read a workflow spec from disk through the cache. Returns the
   * cached row (re-caching if source_hash differs OR if the spec was
   * not previously cached).
   */
  readThrough(sourcePath: string): WorkflowSpecRow {
    // Stamp before opening the file. If an edit races the read, a later stat must not be hidden by a timestamp
    // assigned after that edit and after parse-error handling.
    const capturedAt = this.now().toISOString();
    const { spec, sourceHash } = readSpecFile(sourcePath, capturedAt);
    const named = this.db
      .prepare(
        `SELECT * FROM workflow_specs WHERE name = ? AND version = ?`,
      )
      .get(spec.id, spec.version) as SpecRow | undefined;
    // Diagnostic names are filename fallbacks, not parsed workflow identities.
    // Recover the owning source row in place once that file parses again.
    // An error row that still holds a stored spec was a cached version blanked by an earlier
    // diagnostic writer: it is the only copy of that version, so it is never reused or removed
    // here (#503). Only rows with no stored spec are diagnostic-only.
    const diagnosticOnly = `status = 'error'${this.hasSpecJsonColumn ? " AND spec_json IS NULL" : ""}`;
    const diagnostic = !named && this.hasDiagnosticColumns
      ? this.db.prepare(`SELECT * FROM workflow_specs WHERE source_path = ? AND ${diagnosticOnly}`).get(sourcePath) as SpecRow | undefined
      : undefined;
    const existing = named ?? diagnostic;
    // A file moved away from a path that no longer exists keeps its cached row: record the new
    // path, so the scanner's removal pass does not delete the current version (#511). A retained
    // row whose file is back is made valid again.
    const moved = existing !== undefined && existing.source_path !== sourcePath && !existsSync(existing.source_path);
    // A successful parse supersedes this file's diagnostic-only rows (#503). A versioned row may
    // still back running work and is never touched here.
    const cleared = this.hasDiagnosticColumns
      ? this.db
        .prepare(`DELETE FROM workflow_specs WHERE source_path = ? AND ${diagnosticOnly} AND version = '' AND spec_id != ?`)
        .run(sourcePath, existing?.spec_id ?? "").changes
      : 0;
    if (existing && existing.status !== "error" && existing.status !== RETAINED_STATUS && !moved && existing.source_hash === sourceHash) {
      // A read verifies the timestamp only for its own source path, even when another copy has matching bytes. Advance only forward:
      // this pre-read stamp is safe for stat-only skips, while a backwards clock must not replace a newer observation.
      const existingCachedAtMs = Date.parse(existing.cached_at);
      const capturedAtMs = Date.parse(capturedAt);
      const shouldAdvanceObservation = existing.source_path === sourcePath && Number.isFinite(capturedAtMs) && (
        Number.isFinite(existingCachedAtMs)
          ? existingCachedAtMs < capturedAtMs
          : cleared > 0
      );
      if (shouldAdvanceObservation) {
        this.db.prepare(`UPDATE workflow_specs SET cached_at = ? WHERE spec_id = ?`).run(capturedAt, existing.spec_id);
        existing.cached_at = capturedAt;
      }
      // readThrough is file-authoritative: return the freshly parsed
      // file spec so validation sees non-column metadata such as
      // workflow.entry and workflow.invariants.
      // OPR.0.4.6.WF1: self-heal legacy rows — backfill spec_json so
      // PROJECTION-time consumers (getByNameVersion) also see the full
      // spec (loop_guards/invariants/closure/entry were dropped by the
      // column-only reconstruction before migration 050).
      if (this.hasSpecJsonColumn && !existing.spec_json) {
        this.db
          .prepare(`UPDATE workflow_specs SET spec_json = ? WHERE spec_id = ?`)
          .run(JSON.stringify(spec), existing.spec_id);
      }
      return rowToWorkflowSpec(existing, spec);
    }
    const cachedAt = capturedAt;
    const purpose = spec.objective ?? null;
    const targetRig = spec.target?.rig ?? null;
    const rolesJson = JSON.stringify(spec.roles);
    const stepsJson = JSON.stringify(spec.steps);
    const coordinationTerminalTurnRule = spec.coordination_terminal_turn_rule ?? "hot_potato";
    if (existing) {
      // Update in place (same name+version, content changed).
      const specJsonSet = this.hasSpecJsonColumn ? ", spec_json = ?" : "";
      const diagnosticSet = this.hasDiagnosticColumns ? ", status = 'valid', error_message = NULL" : "";
      const updateParams: unknown[] = [
        spec.id,
        spec.version,
        purpose,
        targetRig,
        rolesJson,
        stepsJson,
        coordinationTerminalTurnRule,
        sourcePath,
        sourceHash,
        cachedAt,
      ];
      if (this.hasSpecJsonColumn) updateParams.push(JSON.stringify(spec));
      updateParams.push(existing.spec_id);
      const replaceRow = this.db
        .prepare(
          `UPDATE workflow_specs SET
             name = ?, version = ?,
             purpose = ?, target_rig = ?, roles_json = ?, steps_json = ?,
             coordination_terminal_turn_rule = ?, source_path = ?,
             source_hash = ?, cached_at = ?${specJsonSet}${diagnosticSet}
           WHERE spec_id = ?`,
        );
      // The runs' kept copies and the row's replacement are one transaction, so a stop between them can't leave a run
      // on a new path with an old spec (#2607).
      const kept = this.db.transaction(() => {
        const note = this.keepRunsOnTheirFile(existing, sourcePath, sourceHash);
        replaceRow.run(...(updateParams as never[]));
        return note;
      })();
      if (kept) console.warn(kept);
      return rowToWorkflowSpec({
        ...existing,
        name: spec.id,
        version: spec.version,
        ...(this.hasDiagnosticColumns ? { status: "valid", error_message: null } : {}),
        purpose,
        target_rig: targetRig,
        roles_json: rolesJson,
        steps_json: stepsJson,
        coordination_terminal_turn_rule: coordinationTerminalTurnRule,
        source_path: sourcePath,
        source_hash: sourceHash,
        cached_at: cachedAt,
      }, spec);
    }
    const specId = ulid();
    const insertCols = this.hasSpecJsonColumn ? ", spec_json" : "";
    const insertPlaceholder = this.hasSpecJsonColumn ? ", ?" : "";
    const insertParams: unknown[] = [
      specId,
      spec.id,
      spec.version,
      purpose,
      targetRig,
      rolesJson,
      stepsJson,
      coordinationTerminalTurnRule,
      sourcePath,
      sourceHash,
      cachedAt,
    ];
    if (this.hasSpecJsonColumn) insertParams.push(JSON.stringify(spec));
    this.db
      .prepare(
        `INSERT INTO workflow_specs (
           spec_id, name, version, purpose, target_rig,
           roles_json, steps_json, coordination_terminal_turn_rule,
           source_path, source_hash, cached_at${insertCols}
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${insertPlaceholder})`,
      )
      .run(...(insertParams as never[]));
    return rowToWorkflowSpec({
      spec_id: specId,
      name: spec.id,
      version: spec.version,
      purpose,
      target_rig: targetRig,
      roles_json: rolesJson,
      steps_json: stepsJson,
      coordination_terminal_turn_rule: coordinationTerminalTurnRule,
      source_path: sourcePath,
      source_hash: sourceHash,
      cached_at: cachedAt,
    }, spec);
  }

  /**
   * Cache a deterministic generated spec without manufacturing an authored
   * workflow file.  Lifecycle compilation is read-only; this method is called
   * only by the later instantiate boundary, where the runtime needs the normal
   * spec-cache row for projection and restart recovery.
   */
  putGenerated(spec: WorkflowSpec, sourcePath: string, sourceHash: string): WorkflowSpecRow {
    const existing = this.db
      .prepare(`SELECT * FROM workflow_specs WHERE name = ? AND version = ?`)
      .get(spec.id, spec.version) as SpecRow | undefined;
    const cachedAt = this.now().toISOString();
    const purpose = spec.objective ?? null;
    const targetRig = spec.target?.rig ?? null;
    const rolesJson = JSON.stringify(spec.roles);
    const stepsJson = JSON.stringify(spec.steps);
    const coordinationTerminalTurnRule = spec.coordination_terminal_turn_rule ?? "hot_potato";
    if (existing) {
      if (existing.source_hash !== sourceHash) {
        throw new WorkflowSpecError(
          "generated_spec_identity_collision",
          `generated workflow ${spec.id}@${spec.version} already names different source bytes`,
          { sourcePath, sourceHash, cachedSourcePath: existing.source_path, cachedSourceHash: existing.source_hash },
        );
      }
      return rowToWorkflowSpec(existing, spec);
    }
    const specId = ulid();
    const extraCols = this.hasSpecJsonColumn ? ", spec_json" : "";
    const extraValue = this.hasSpecJsonColumn ? ", ?" : "";
    const params: unknown[] = [
      specId,
      spec.id,
      spec.version,
      purpose,
      targetRig,
      rolesJson,
      stepsJson,
      coordinationTerminalTurnRule,
      sourcePath,
      sourceHash,
      cachedAt,
    ];
    if (this.hasSpecJsonColumn) params.push(JSON.stringify(spec));
    this.db.prepare(
      `INSERT INTO workflow_specs (
         spec_id, name, version, purpose, target_rig, roles_json, steps_json,
         coordination_terminal_turn_rule, source_path, source_hash, cached_at${extraCols}
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${extraValue})`,
    ).run(...(params as never[]));
    return rowToWorkflowSpec({
      spec_id: specId,
      name: spec.id,
      version: spec.version,
      purpose,
      target_rig: targetRig,
      roles_json: rolesJson,
      steps_json: stepsJson,
      coordination_terminal_turn_rule: coordinationTerminalTurnRule,
      source_path: sourcePath,
      source_hash: sourceHash,
      cached_at: cachedAt,
    }, spec);
  }

  getByNameVersion(name: string, version: string): WorkflowSpecRow | null {
    const row = this.db
      .prepare(`SELECT * FROM workflow_specs WHERE name = ? AND version = ?`)
      .get(name, version) as SpecRow | undefined;
    return row ? rowToWorkflowSpec(row) : null;
  }

  /** The spec as one INSTANCE sees it, with `member@{rig}` targets resolved against the instance's bound rig. Use this
   *  wherever a running instance reads its roles; `getByNameVersion` keeps the literal `{rig}`.
   *  The cache row is the instance's spec while it still comes from the file the instance started from, so an edit to
   *  that file reaches the run (a resume re-resolves its owner from it). Once another file with the same id and version
   *  has replaced the row, the instance runs the spec it started with instead (#2607). */
  getForInstance(instance: { workflowName: string; workflowVersion: string; boundRig: string | null; boundPod?: string | null; startedSpec?: StartedWorkflowSpec | null }): WorkflowSpecRow | null {
    const row = this.getByNameVersion(instance.workflowName, instance.workflowVersion);
    const started = instance.startedSpec;
    if (started && (!row || !sameSourceFile(row.sourcePath, started.sourcePath))) {
      const spec = started.spec;
      return bindRowToRig({
        specId: row?.specId ?? "", name: instance.workflowName, version: instance.workflowVersion,
        purpose: spec.objective ?? null, targetRig: spec.target?.rig ?? null, spec,
        coordinationTerminalTurnRule: spec.coordination_terminal_turn_rule ?? "hot_potato",
        sourcePath: started.sourcePath, sourceHash: "", cachedAt: "",
      }, instance.boundRig, instance.boundPod ?? null);
    }
    return row ? bindRowToRig(row, instance.boundRig, instance.boundPod ?? null) : null;
  }

  /**
   * OPR.0.3.3.04.1: resolve a passed identifier to a cached spec's STORED
   * (already-resolved) sourcePath by NAME / cache-key. Returns the source_path
   * of the named valid spec (latest version when several exist), or null when no
   * cached spec carries that name.
   *
   * Used so `workflow instantiate <discovered-name>` works for a fresh operator
   * without a hidden file path: the seeded built-ins are cached by name with the
   * sourcePath the starter-spec-loader already resolved at seed time (e.g.
   * `dist/builtins/workflow-specs/...` in a shipped install). Resolution returns
   * that STORED path verbatim - it does NOT re-derive a path from source-tree
   * assumptions, so it stays production-layout safe (cf. the slice-16
   * source-tree-vs-dist lesson). The `version != ''` guard excludes slice-11
   * diagnostic rows (keyed by file basename with an empty version); valid specs
   * always carry a version (parseWorkflowSpec requires workflow.version). We
   * filter on `version` rather than the slice-11 `status` column so resolution
   * does not depend on a later migration being present.
   */
  resolveSourcePathByName(name: string): string | null {
    const row = this.db
      .prepare(
        `SELECT source_path FROM workflow_specs
           WHERE name = ? AND version != ''${this.hasDiagnosticColumns ? ` AND status != '${RETAINED_STATUS}'` : ""}
           ORDER BY version DESC LIMIT 1`,
      )
      .get(name) as { source_path: string } | undefined;
    return row?.source_path ?? null;
  }

  /**
   * Lists every cached spec, ordered by name then version. Used by the
   * `GET /api/workflow/specs` endpoint. Cheap —
   * the workflow_specs table is bounded by the number of operator-
   * authored + built-in starter specs (single-host MVP).
   */
  listAll(): WorkflowSpecRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM workflow_specs${this.hasDiagnosticColumns ? ` WHERE status != '${RETAINED_STATUS}'` : ""} ORDER BY name, version`)
      .all() as SpecRow[];
    return rows.map((row) => rowToWorkflowSpec(row));
  }

  /**
   * Slice 11 (workflow-spec-folder-discovery) — diagnostic row writer.
   * Used by scanWorkflowSpecFolder when YAML parse / validation fails
   * so the Library UI can render an error row at the same path the
   * user dropped a malformed workflow YAML into. The row's name field
   * falls back to the source file basename so the Library has a
   * stable label even when the YAML couldn't be parsed.
   *
   * One diagnostic row per source_path: writeDiagnostic updates the
   * path's existing diagnostic row (status 'error') or inserts one. It
   * never rewrites a cached valid version, because a running workflow
   * may still read that version by name and version (#503). A passing
   * readThrough removes the path's diagnostic rows, or turns the only
   * row of a never-valid file into the valid row.
   */
  writeDiagnostic(opts: {
    sourcePath: string;
    sourceHash: string;
    errorMessage: string;
    /** Capture time from the read that failed, when available. */
    cachedAt?: string;
  }): void {
    const cachedAt = opts.cachedAt ?? this.now().toISOString();
    const existing = this.db
      .prepare(`SELECT spec_id FROM workflow_specs WHERE source_path = ? AND status = 'error'`)
      .get(opts.sourcePath) as { spec_id: string } | undefined;
    // A diagnostic row is named after its file. When another row already holds that name with no
    // version (a retained version a previous writer blanked, or a same-named file in another
    // folder), use the file's path instead, which no other diagnostic row holds (#511).
    const basename = opts.sourcePath.split("/").pop() ?? opts.sourcePath;
    const basenameTaken = this.db
      .prepare(`SELECT 1 FROM workflow_specs WHERE name = ? AND version = '' AND spec_id != ?`)
      .get(basename, existing?.spec_id ?? "") !== undefined;
    const fallbackName = basenameTaken ? opts.sourcePath : basename;
    if (existing) {
      this.db
        .prepare(
          `UPDATE workflow_specs SET
             status = 'error',
             error_message = ?,
             name = ?,
             version = '',
             purpose = NULL,
             target_rig = NULL,
             roles_json = '{}',
             steps_json = '[]',
             coordination_terminal_turn_rule = 'hot_potato',
             source_hash = ?,
             cached_at = ?
           WHERE spec_id = ?`,
        )
        .run(opts.errorMessage, fallbackName, opts.sourceHash, cachedAt, existing.spec_id);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO workflow_specs (
           spec_id, name, version, purpose, target_rig,
           roles_json, steps_json, coordination_terminal_turn_rule,
           source_path, source_hash, cached_at, status, error_message
         ) VALUES (?, ?, '', NULL, NULL, '{}', '[]', 'hot_potato', ?, ?, ?, 'error', ?)`,
      )
      .run(ulid(), fallbackName, opts.sourcePath, opts.sourceHash, cachedAt, opts.errorMessage);
  }

  /**
   * Slice 11 — remove cache row by source_path (used when scanner
   * detects a workflow YAML was deleted from disk). Returns the
   * number of rows removed (0 when no row exists for that path).
   */
  /**
   * #511 — an unfinished workflow instance (active, waiting, or failed and still resumable) reads
   * its pinned spec by name and version. Such a version outlives its source file until that work
   * ends. A missing instances table (older harnesses) pins nothing.
   */
  isPinnedByUnfinishedWork(name: string, version: string): boolean {
    try {
      return this.db
        .prepare(`SELECT 1 FROM workflow_instances WHERE workflow_name = ? AND workflow_version = ? AND status IN ('active', 'waiting', 'failed') LIMIT 1`)
        .get(name, version) !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * #511 — the workflow name and version a cached row stands for. A row that a previous
   * diagnostic writer blanked (status error, no version) still carries them in its stored spec.
   */
  storedIdentity(specId: string): { name: string; version: string } | null {
    const row = this.db.prepare(`SELECT * FROM workflow_specs WHERE spec_id = ?`).get(specId) as SpecRow | undefined;
    if (!row) return null;
    if (row.version) return { name: row.name, version: row.version };
    if (!row.spec_json) return null;
    try {
      const stored = JSON.parse(row.spec_json) as { id?: unknown; version?: unknown };
      return typeof stored.id === "string" && typeof stored.version === "string" ? { name: stored.id, version: stored.version } : null;
    } catch {
      return null;
    }
  }

  /** #511 — keep a pinned version whose file is gone: readable by name and version, hidden from discovery. */
  retain(specId: string): void {
    this.db.prepare(`UPDATE workflow_specs SET status = '${RETAINED_STATUS}' WHERE spec_id = ?`).run(specId);
  }

  /** #2635 — every cached row's id, source path and status (retained and diagnostic rows too). */
  listRowRefs(): Array<{ specId: string; sourcePath: string; status: string | null }> {
    const status = this.hasDiagnosticColumns ? "status" : "NULL AS status";
    return (this.db.prepare(`SELECT spec_id, source_path, ${status} FROM workflow_specs ORDER BY source_path, spec_id`).all() as
      Array<{ spec_id: string; source_path: string; status: string | null }>)
      .map((row) => ({ specId: row.spec_id, sourcePath: row.source_path, status: row.status }));
  }

  removeBySpecId(specId: string): number {
    return this.db.prepare(`DELETE FROM workflow_specs WHERE spec_id = ?`).run(specId).changes;
  }

  removeBySourcePath(sourcePath: string): number {
    const result = this.db
      .prepare(`DELETE FROM workflow_specs WHERE source_path = ?`)
      .run(sourcePath);
    return result.changes;
  }

  /**
   * OPR.0.3.2.22 Bug 4 — prune cached rows whose source_path lives in
   * noise directories that the post-Bug-4 walkYamlFiles SKIP_DIRS
   * guard now refuses to scan. Without this prune, rows that were
   * inserted before the SKIP_DIRS guard landed would survive forever
   * (the scanner cleanup at spec-library-workflow-scanner.ts only
   * fires for paths starting with the workspace `workflows/` folder
   * prefix). Called once at startup. Returns the number of rows
   * removed.
   *
   * installRoot guard (Bug 4 follow-up): when supplied, rows whose
   * source_path starts with the install root are PRESERVED even if
   * they match a noise pattern. This is the load-bearing safety for
   * shipped built-in workflow specs that live at
   * `<pkg>/dist/builtins/workflow-specs/` in production npm-published
   * daemons — without this guard the unscoped DELETE would nuke
   * every shipped built-in on every boot. Pass
   * `getOpenRigInstallRoot()` from cwd-resolution at the call site.
   * When omitted, no install-root preservation is applied (test-only
   * convenience for tests that operate fully outside any install).
   */
  pruneNoiseDirRows(installRoot?: string): number {
    const guardClause = installRoot ? ` AND source_path NOT LIKE ? || '%'` : "";
    const params: string[] = installRoot ? [installRoot] : [];
    const result = this.db
      .prepare(
        `DELETE FROM workflow_specs WHERE (
           source_path LIKE '%/.worktrees/%'
           OR source_path LIKE '%/node_modules/%'
           OR source_path LIKE '%/.git/%'
           OR source_path LIKE '%/dist/%'
           OR source_path LIKE '%/build/%'
           OR source_path LIKE '%/.turbo/%'
           OR source_path LIKE '%/.next/%'
         )${guardClause}`,
      )
      .run(...params);
    return result.changes;
  }

  getByIdOrThrow(specId: string): WorkflowSpecRow {
    const row = this.db
      .prepare(`SELECT * FROM workflow_specs WHERE spec_id = ?`)
      .get(specId) as SpecRow | undefined;
    if (!row) {
      throw new WorkflowSpecError(
        "spec_not_found",
        `workflow spec ${specId} not found in cache`,
        { specId },
      );
    }
    return rowToWorkflowSpec(row);
  }
}

const warnedLegacyRehydrations = new Set<string>();

/** Exported for the named honest-degrade test only. */
export function resetLegacyRehydrationWarnings(): void {
  warnedLegacyRehydrations.clear();
}

function warnLegacyRehydrationOnce(name: string, version: string): void {
  const key = `${name}@${version}`;
  if (warnedLegacyRehydrations.has(key)) return;
  warnedLegacyRehydrations.add(key);
  console.warn(
    `workflow spec ${key} rehydrated WITHOUT full fidelity (pre-050 cache row: loop_guards/invariants/closure/entry unavailable at projection). Re-register the spec file to heal the cache row: touch it in the workflows folder so the next scan re-reads it, or instantiate it by path (rig workflow validate is read-only and does not heal it).`,
  );
}

function readSpecFile(sourcePath: string, cachedAt?: string): { spec: WorkflowSpec; sourceHash: string } {
  if (!existsSync(sourcePath)) {
    throw new WorkflowSpecError(
      "spec_file_missing",
      `workflow spec file not found at ${sourcePath}`,
      { sourcePath },
    );
  }
  const raw = readFileSync(sourcePath, "utf-8");
  const sourceHash = createHash("sha256").update(raw).digest("hex");
  try {
    return { spec: parseWorkflowSpec(raw, sourcePath), sourceHash };
  } catch (error) {
    if (cachedAt && ((typeof error === "object" && error !== null) || typeof error === "function")) {
      failedSpecReads.set(error as object, { sourceHash, cachedAt });
    }
    throw error;
  }
}

function rowToWorkflowSpec(row: SpecRow, parsedSpec?: WorkflowSpec): WorkflowSpecRow {
  // OPR.0.4.6.WF1: prefer, in order — the freshly file-parsed spec
  // (readThrough's file-authoritative override), then the STORED full
  // spec (migration 050 spec_json — what makes loop_guards/invariants/
  // closure/entry visible at PROJECTION time via getByNameVersion),
  // then the legacy column-only reconstruction (pre-050 rows; those
  // fields are honestly absent until the row self-heals on next
  // readThrough).
  const storedSpec: WorkflowSpec | undefined =
    !parsedSpec && row.spec_json
      ? (JSON.parse(row.spec_json) as WorkflowSpec)
      : undefined;
  const hydrated = parsedSpec ?? storedSpec;
  if (!hydrated) {
    // The residual worst case (arch fold, mid-build contract): a
    // legacy pre-050 row whose source file may be gone, resolved at
    // projection time — the reconstruction below has NO
    // loop_guards/invariants/closure/entry. The degrade must be
    // VISIBLE, never a silent no-guards run. Once per spec per
    // process (bounded noise; the condition holds until healed).
    warnLegacyRehydrationOnce(row.name, row.version);
  }
  const spec: WorkflowSpec = hydrated
    ? {
        ...hydrated,
        coordination_terminal_turn_rule:
          hydrated.coordination_terminal_turn_rule ?? row.coordination_terminal_turn_rule,
      }
    : {
        id: row.name,
        version: row.version,
        objective: row.purpose ?? undefined,
        target: row.target_rig ? { rig: row.target_rig } : undefined,
        roles: JSON.parse(row.roles_json) as WorkflowSpec["roles"],
        steps: JSON.parse(row.steps_json) as WorkflowSpec["steps"],
        coordination_terminal_turn_rule: row.coordination_terminal_turn_rule,
      };
  return {
    specId: row.spec_id,
    name: row.name,
    version: row.version,
    purpose: row.purpose,
    targetRig: row.target_rig,
    spec,
    coordinationTerminalTurnRule: row.coordination_terminal_turn_rule,
    sourcePath: row.source_path,
    sourceHash: row.source_hash,
    cachedAt: row.cached_at,
  };
}
