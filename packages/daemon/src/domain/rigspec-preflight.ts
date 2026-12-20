import { existsSync, statSync } from "node:fs";
import type Database from "better-sqlite3";
import type { RigRepository } from "./rig-repository.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { ExecFn } from "../adapters/tmux.js";
import { RIG_LOGIN_PATH_CHECK, runtimeProbeFailure, runtimeProbeTimeout } from "../adapters/preflight-exec.js";
import { piVersionNotice } from "../adapters/pi-readiness.js";
import type { LegacyRigSpec as RigSpec, PreflightResult, RigSpec as PodRigSpec, RigSpecPod, RigSpecPodMember } from "./types.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { deriveCanonicalSessionName, deriveSessionName, tmuxRenamedSessionError, validateSessionName, validateSessionComponents, VIRTUAL_DOMAIN_TOKENS } from "./session-name.js";

import { shellQuote } from "../adapters/shell-quote.js";
import { mergeSeatEnv, type SeatEnv } from "./seat-env.js";
import { withoutRuntimeHomes } from "./seat-runtime-home.js";
import { isLaunchWrapperRuntime, unsupportedCommunityRunnerLaunchWrapperMessage } from "./launch-wrapper.js";
import { resolveLaunchWrapperArgv, seatRigReachPaths } from "./seat-launch-environment.js";
import { codexRigReach, codexRigReachWarning, type CodexMemberPermissions } from "./codex-member-permissions.js";

const RUNTIME_COMMANDS: Record<string, string> = {
  "claude-code": "claude --version",
  "codex": "codex --version",
  "pi": "pi --version",
  "omp": "omp --version",
  "omp-tui": "omp --version",
};

export function unverifiedModelWarning(seat: string, model: string): string {
  return `${seat}: configured model '${model}' is unverified. Launch checks do not establish model availability or account entitlement; no model call is made to verify it.`;
}

interface RigSpecPreflightDeps {
  rigRepo: RigRepository;
  tmuxAdapter: TmuxAdapter;
  exec: ExecFn;
  cmuxExec: ExecFn;
}

// TODO: AS-T12 — rename to LegacyRigSpecPreflight when routes are migrated
export class RigSpecPreflight {
  readonly db: Database.Database;
  private rigRepo: RigRepository;
  private tmuxAdapter: TmuxAdapter;
  private exec: ExecFn;
  private cmuxExec: ExecFn;

  constructor(deps: RigSpecPreflightDeps) {
    this.db = deps.rigRepo.db;
    this.rigRepo = deps.rigRepo;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.exec = deps.exec;
    this.cmuxExec = deps.cmuxExec;
  }

  async check(spec: RigSpec, includeModelWarnings = true): Promise<PreflightResult> {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Derived session-name validity
    for (const node of spec.nodes) {
      const sessionName = deriveSessionName(spec.name, node.id);
      if (!validateSessionName(sessionName)) {
        errors.push(`Derived session name '${sessionName}' is invalid for node '${node.id}'`);
      } else {
        const renamed = tmuxRenamedSessionError(sessionName);
        if (renamed) errors.push(`${node.id}: ${renamed}`);
      }
    }

    // M1 A1 — reserved rig names (the RIG-slot half of the reserved-token rail; the
    // host-slot half is RESERVED_HOST_IDS). Source = the A2 virtual-domain closed set
    // (VIRTUAL_DOMAIN_TOKENS, ONE source of truth): a rig named `external` would make
    // `<local>@external` ambiguous with the virtual-domain classifier (member=<local>
    // rig=external vs a virtual-domain ref). Refused at the daemon mint gate.
    if ((VIRTUAL_DOMAIN_TOKENS as readonly string[]).includes(spec.name)) {
      errors.push(`Rig name '${spec.name}' is reserved (virtual-domain token): it would collide with the '<local>@${spec.name}' classifier — pick a different name`);
    }

    // Rig name collision
    const existingRigs = this.rigRepo.listRigs();
    if (existingRigs.some((r) => r.name === spec.name)) {
      errors.push(`Rig name '${spec.name}' already exists`);
    }

    // tmux session name collision
    for (const node of spec.nodes) {
      const sessionName = deriveSessionName(spec.name, node.id);
      // A name tmux would rename is already refused above, and probing it fails ("can't find pane").
      if (validateSessionName(sessionName) && !tmuxRenamedSessionError(sessionName)) {
        const exists = await this.tmuxAdapter.hasSession(sessionName);
        if (exists) {
          errors.push(`tmux session '${sessionName}' already exists for node '${node.id}'`);
        }
      }
    }

    // Resolve once: a failed project lookup is a preflight error, including the
    // later Codex reach advisory, which must not attempt the same lookup again.
    const resolvedCwds = new Map<string, string>();
    // cwd existence
    for (const node of spec.nodes) {
      if (node.cwd) {
        let cwd: string;
        try { cwd = resolveAuthoredCwd(node.cwd, null); resolvedCwds.set(node.id, cwd); }
        catch (err) { errors.push(`${node.id}: ${(err as Error).message}`); continue; }
        if (!existsSync(cwd)) {
          errors.push(`cwd '${cwd}' does not exist for node '${node.id}'`);
        } else {
          try {
            if (!statSync(cwd).isDirectory()) {
              errors.push(`cwd '${cwd}' is not a directory for node '${node.id}'`);
            }
          } catch {
            errors.push(`cwd '${cwd}' is not accessible for node '${node.id}'`);
          }
        }
      }
    }

    // Runtime availability
    const checkedRuntimes = new Set<string>();
    for (const node of spec.nodes) {
      if (includeModelWarnings && node.model) warnings.push(unverifiedModelWarning(node.id, node.model));
      if (checkedRuntimes.has(node.runtime)) continue;
      checkedRuntimes.add(node.runtime);

      const cmd = RUNTIME_COMMANDS[node.runtime];
      if (cmd) {
        try {
          const output = await this.exec(cmd);
          if (node.runtime === "pi") warnings.push(piVersionNotice(output));
        } catch (err) {
          if (node.runtime === "pi") errors.push(...piAvailabilityFailure(err, warnings));
          else errors.push(runtimeProbeTimeout(err) ?? `Runtime '${node.runtime}' not available (${cmd} failed: ${runtimeProbeFailure(err)})`);
        }
      }
    }

    for (const node of spec.nodes) {
      if (node.runtime === "codex" && (!node.cwd || resolvedCwds.has(node.id))) warnRigReach(node.id, node.codexPermissions, resolvedCwds.get(node.id), warnings);
    }
    if (errors.length === 0) {
      await warnRigLoginPath(spec.nodes.filter(node => node.runtime === "codex").map(node => ({ label: node.id, env: {} })), this.exec, warnings);
    }

    // cmux layout hints: warning if cmux unavailable and spec uses hints
    const hasLayoutHints = spec.nodes.some((n) => n.surfaceHint || n.workspace);
    if (hasLayoutHints) {
      try {
        await this.cmuxExec("cmux capabilities --json");
      } catch {
        warnings.push("cmux is not available; layout hints (surfaceHint/workspace) cannot be applied");
      }
    }

    return {
      ready: errors.length === 0,
      warnings,
      errors,
    };
  }
}

// -- Rebooted rig preflight (AgentSpec reboot) --

import { RigSpecCodec } from "./rigspec-codec.js";
import { RigSpecSchema, poolAdvisories } from "./rigspec-schema.js";
import { resolveAgentRef, type AgentResolverFsOps, type ResolvedAgentSpec, agentSpecAdvisoryWarnings } from "./agent-resolver.js";
import { selectedPluginPaths, type ResolutionContext, type ResolutionResult, type ResolvedResources } from "./profile-resolver.js";
import { withNodeConfigResolver } from "./profile-resolution-worker.js";
import { selectedCorePluginDir } from "./claude-core-plugin-env.js";
import { resolvePluginPath } from "./projection-planner.js";
import { releaseScanCache } from "./skill-discovery.js";
import { randomUUID } from "node:crypto";
import { getOpenRigInstallCwdError, resolveAuthoredCwd, resolveLaunchCwd, type PlannedProjectRoots } from "./cwd-resolution.js";
import nodePath from "node:path";
import { loadCommunityHarnessPreset } from "./community-harness-presets.js";
import { BUILT_IN_RUNTIMES } from "./built-in-runtimes.js";
import { validateClaudeActivityHookDelivery, CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE } from "./claude-activity-hooks.js";
import {
  resolvePermissionPolicyAttachment,
  resolvePermissionPolicyRefValue,
  type ResolvedPolicyAttachment,
} from "./permission-policy/policy-ref.js";

// Slice 51-01 (OPR.0.5.1.1): `stub` is a first-class runtime (the deterministic node-script fake harness
// through the real orchestrator) — admitted at the modern-pod preflight gate alongside the real runtimes.
const SUPPORTED_RUNTIMES = BUILT_IN_RUNTIMES;

// Default daemon-shipped asset paths for the managed Claude activity hooks — the SAME files the
// ClaudeCodeAdapter is wired with in startup.ts (validation is the shared module either way).
// Overridable via PreflightSpecContext.claudeActivityAssets for fixture-injecting tests.
const DEFAULT_ACTIVITY_RELAY_PATH = nodePath.resolve(import.meta.dirname, "../../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");
const DEFAULT_CLAUDE_HOOKS_MANIFEST_PATH = nodePath.resolve(import.meta.dirname, "../../assets/plugins/openrig-core/hooks/claude.json");

export interface RigPreflightInput {
  includeModelWarnings?: boolean;
  /** One-off launch environment, merged after the rig and member declarations. */
  envOverride?: SeatEnv;
  rigSpecYaml: string;
  rigRoot: string;
  cwdOverride?: string;
  plannedProjectRoots?: PlannedProjectRoots;
  fsOps: AgentResolverFsOps;
  /** Config-resolved managed skill catalog root. Must match runtime resolution. */
  skillsRoot?: string;
  systemSkills?: string[];
  systemWorldError?: string;
  rigNameOverride?: string;
  externalQualifiedIds?: Iterable<string>;
  claudeActivityAssets?: { relayPath?: string; manifestPath?: string };
  inheritedPermissionPolicy?: PreflightSpecContext["inheritedPermissionPolicy"];
  materializeOnly?: PreflightSpecContext["materializeOnly"];
}

/**
 * OPR.0.3.3.24: the non-YAML context the preflight CORE needs alongside an
 * already-parsed+validated spec. (YAML is only the input adapter at the front.)
 */
export interface PreflightSpecContext {
  includeModelWarnings?: boolean;
  envOverride?: SeatEnv;
  rigRoot: string;
  cwdOverride?: string;
  plannedProjectRoots?: PlannedProjectRoots;
  fsOps: AgentResolverFsOps;
  /** Config-resolved managed skill catalog root. Must match runtime resolution. */
  skillsRoot?: string;
  systemSkills?: string[];
  systemWorldError?: string;
  rigNameOverride?: string;
  /** True when no session is created after this preflight (materialize-only, `rig adopt`), so
   *  a session name tmux would rename is not refused: no session is created under it. */
  materializeOnly?: boolean;
  /** Effective persisted target-rig attachment for structured expansion.
   * Explicit member/fragment refs still win; this is the inherited fallback. */
  inheritedPermissionPolicy?: Pick<
    ResolvedPolicyAttachment,
    "ref" | "origin" | "resolvedTarget" | "declaringDir" | "launchPosture"
  >;
  /** OPR.0.3.4.7 — exec for async probes (Codex profile-LOAD). When omitted,
   *  the Codex profile probe is skipped (backwards-compatible for callers that
   *  cannot provide exec, e.g. legacy sync-only test paths). */
  exec?: (cmd: string) => Promise<string>;
  /** Managed Claude activity-hook delivery asset paths (relay + canonical manifest). Defaults to
   *  the daemon-shipped assets (same as the ClaudeCodeAdapter); tests inject fixtures. Validated
   *  via the SHARED delivery check so preflight + adapter cannot drift. */
  claudeActivityAssets?: { relayPath?: string; manifestPath?: string };
}

/**
 * Seam C: describe each seat's effective permission-policy attachment without
 * changing readiness or state. The existing Seam-B resolver remains the one
 * source of truth for member-over-rig precedence, origin, and launch posture.
 */
export function permissionPolicyDiscoveryWarnings(
  rigSpec: PodRigSpec,
  preflightCtx: Pick<PreflightSpecContext, "rigRoot" | "fsOps" | "inheritedPermissionPolicy" | "rigNameOverride">,
): string[] {
  const warnings: string[] = [];
  // The rig these seats launch in: an append names its stored target, whatever the template is called.
  const kernel = (preflightCtx.rigNameOverride ?? rigSpec.name) === "kernel";
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      const logicalId = `${pod.id}.${member.id}`;
      const ref = resolvePermissionPolicyRefValue(member.permissionPolicy, rigSpec.permissionPolicy);
      const attachment = ref
        ? resolvePermissionPolicyAttachment(ref, preflightCtx.rigRoot, {
          readFile: (path) => preflightCtx.fsOps.readFile(path),
        })
        : preflightCtx.inheritedPermissionPolicy;
      if (!attachment) {
        warnings.push(`${logicalId}: permission_policy absent; launch_posture=floor`);
        // The absent line stays as ruled (5f37e40f); a separate line says what the seat launches with.
        const newClaudeTeam = !kernel && preflightCtx.rigNameOverride === undefined
          && member.runtime === "claude-code" && member.claudePermissions === undefined;
        const teamDefault = newClaudeTeam
          ? logicalId + ": new Claude team default selects native Auto (--permission-mode auto), unless the seat already has its own permission choice"
          : absentPolicyTeamDefault(logicalId, member.runtime, kernel);
        if (teamDefault) warnings.push(teamDefault);
        continue;
      }
      if (attachment.origin === "deliberate_none") {
        // RULED amendment (5f37e40f): the three-way distinction renders — a
        // RECORDED choice is not absence; the posture claim stays byte-equal
        // to the absent floor (P2), only the record wording differs.
        warnings.push(`${logicalId}: permission_policy: none (deliberate choice — recorded); launch_posture=floor`);
        continue;
      }
      warnings.push(`${logicalId}: permission_policy ref="${attachment.ref}" origin=${attachment.origin} launch_posture=${attachment.launchPosture}`
        + configPolicyNote(attachment, member.runtime, kernel));
    }
  }
  return warnings;
}

/** A team Claude Code or Codex seat with no policy launches at the floor with the team default's allowances, which the
 *  bare absent line doesn't say. The plan can't see a seat's own permission mode, Codex envelope or named Codex profile,
 *  any of which replaces the default, so the line says that too. Kernel, Pi and terminal seats get no line. */
function absentPolicyTeamDefault(logicalId: string, runtime: string, kernel: boolean): string | null {
  if (kernel || (runtime !== "claude-code" && runtime !== "codex")) return null;
  return `${logicalId}: no permission policy, so this seat launches at the floor with the team default's allowances,`
    + " unless it has its own permission mode, Codex envelope or named Codex profile";
}

/** A config-surface policy (a built-in such as standard, open or locked, or a custom one) is recorded, but its rules
 *  aren't applied at launch. So its line says what the seat launches with, rather than a bare floor that reads as the
 *  policy taking effect: a team seat with standard or open keeps the team default's allowances (as with no policy),
 *  and any other one launches without them. A seat's own native mode, Codex envelope or profile still decides first,
 *  and the plan can't see those, so both branches say so. */
function configPolicyNote(attachment: { ref: string; origin: string; surface?: string; launchPosture: string },
  runtime: string, kernel: boolean): string {
  const config = attachment.surface === "config" || (attachment.origin === "builtin" && attachment.surface === undefined);
  // Pi and terminal seats have no permission rules or team default to describe.
  if (!config || attachment.launchPosture !== "floor" || (runtime !== "claude-code" && runtime !== "codex")) return "";
  const notApplied = `; ${attachment.ref} is recorded, but its rules aren't applied at launch`;
  if (!kernel && (attachment.ref === "builtin:standard" || attachment.ref === "builtin:open")) {
    return `${notApplied}: this seat launches at the floor with the team default's allowances, unless it has its own permission`
      + " choice, rules or named Codex profile (the applying-a-permission-policy skill applies more per seat)";
  }
  return `${notApplied}: unless the seat has an explicit native permission mode, Codex envelope or named Codex profile, it`
    + " launches at the floor without the team default's allowances until its rules are applied per seat (the"
    + " applying-a-permission-policy skill)";
}

/**
 * Rebooted rig preflight: validates rig spec, resolves all agent refs + profiles,
 * checks runtimes and cwd. Pure domain, no side effects beyond filesystem reads.
 * Returns the existing PreflightResult shape (ready + warnings[] + errors[]).
 * @param input - rig spec YAML, rig root, and filesystem ops
 * @returns PreflightResult
 */
export async function rigPreflight(input: RigPreflightInput & { exec?: (cmd: string) => Promise<string> }): Promise<PreflightResult> {
  // FRONT-END (OPR.0.3.3.24): YAML is only the input adapter. Parse + validate +
  // normalize, then delegate every actual check to the structured core so
  // callers holding an already-parsed+validated spec (expand / add_member)
  // preflight it WITHOUT a YAML round-trip. Mirrors the materialize-core split.
  let rigSpec: PodRigSpec;
  let raw: unknown;
  try {
    raw = RigSpecCodec.parse(input.rigSpecYaml);
    const validation = RigSpecSchema.validate(raw, { externalQualifiedIds: input.externalQualifiedIds });
    if (!validation.valid) {
      return { ready: false, errors: validation.errors, warnings: [] };
    }
    rigSpec = RigSpecSchema.normalize(raw as Record<string, unknown>);
  } catch (err) {
    return { ready: false, errors: [`Parse error: ${(err as Error).message}`], warnings: [] };
  }

  // #3395: the pool advisories join the load warnings here, once; the structured core below and the
  // instantiator's own preflight do not add them, so import and bootstrap plan/apply report each one once.
  const result = await preflightValidatedSpec(rigSpec, {
    includeModelWarnings: input.includeModelWarnings,
    rigRoot: input.rigRoot,
    cwdOverride: input.cwdOverride,
    plannedProjectRoots: input.plannedProjectRoots,
    envOverride: input.envOverride,
    fsOps: input.fsOps,
    skillsRoot: input.skillsRoot,
    rigNameOverride: input.rigNameOverride,
    inheritedPermissionPolicy: input.inheritedPermissionPolicy,
    materializeOnly: input.materializeOnly,
    exec: input.exec,
    claudeActivityAssets: input.claudeActivityAssets,
  });
  const pool = poolAdvisories(raw);
  return pool.length > 0 ? { ...result, warnings: [...result.warnings, ...pool] } : result;
}

/**
 * preflight CORE (OPR.0.3.3.24): every preflight check operates on the
 * normalized spec + non-YAML context (session-name components, agent_ref/profile
 * resolution, runtime, cwd). Extracted from rigPreflight with byte-identical
 * checks/order/error-strings so expand/add_member preflight a structured spec
 * with no YAML round-trip; rigPreflight(yaml) is the parse/normalize front over it.
 */
export async function preflightValidatedSpec(rigSpec: PodRigSpec, preflightCtx: PreflightSpecContext): Promise<PreflightResult> {
  // Members share raw skill scans of identical inputs within this preflight only (#1653). The worker's copy ends
  // with the worker; the release covers the in-process fallback.
  const scanScope = randomUUID();
  try {
    return await withNodeConfigResolver(resolve => preflightMembers(rigSpec, preflightCtx, context => resolve({ ...context, scanScope })));
  } finally {
    releaseScanCache(scanScope);
  }
}

async function preflightMembers(
  rigSpec: PodRigSpec, preflightCtx: PreflightSpecContext,
  resolveNodeConfigAsync: (context: ResolutionContext) => Promise<ResolutionResult>,
): Promise<PreflightResult> {
  const errors: string[] = [];
  const loginTargets: Array<{ label: string; env: SeatEnv }> = [];
  // §6 reconciliation (PM ruling 2026-08-05): seed EMPTY so main's already-folded activity-hook /
  // collision warnings (pushed below during the checks) come FIRST; the incoming permission-policy
  // discovery warnings are APPENDED at the return. Rationale + semantic fence at the return site.
  const warnings: string[] = [];

  // 2. Validate session name components for all pod members
  const effectiveRigName = preflightCtx.rigNameOverride ?? rigSpec.name;
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      const nameErrors = validateSessionComponents(pod.id, member.id, effectiveRigName);
      for (const err of nameErrors) {
        errors.push(`${pod.id}.${member.id}: ${err}`);
      }
      const renamed = nameErrors.length === 0 && !preflightCtx.materializeOnly ? tmuxRenamedSessionError(deriveCanonicalSessionName(pod.id, member.id, effectiveRigName)) : null;
      if (renamed) errors.push(`${pod.id}.${member.id}: ${renamed}`);
    }
  }

  // 3. For each pod member: resolve agent_ref + profile, check runtime, check cwd
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      if (preflightCtx.includeModelWarnings !== false && member.model) warnings.push(unverifiedModelWarning(`${pod.id}.${member.id}`, member.model));
      // Terminal members: skip agent resolution and profile resolution
      if (member.agentRef === "builtin:terminal") {
        // Only validate runtime and cwd for terminal members
        if (!SUPPORTED_RUNTIMES.has(member.runtime)) {
          errors.push(`${pod.id}.${member.id}: unsupported runtime "${member.runtime}"`);
        }
        if (!member.cwd) {
          errors.push(`${pod.id}.${member.id}: cwd is required`);
        }
        try {
          const terminalCwd = resolveLaunchCwd(member.cwd, preflightCtx.rigRoot, preflightCtx.cwdOverride, preflightCtx.plannedProjectRoots);
          const terminalCwdError = getOpenRigInstallCwdError(terminalCwd, preflightCtx.cwdOverride);
          if (terminalCwdError) {
            errors.push(`${pod.id}.${member.id}: ${terminalCwdError}`);
          }
        } catch (err) { errors.push(`${pod.id}.${member.id}: ${(err as Error).message}`); }
        continue;
      }

      // Resolve agent_ref
      const resolveResult = resolveAgentRef(member.agentRef, preflightCtx.rigRoot, preflightCtx.fsOps);
      if (!resolveResult.ok) {
        const msg = resolveResult.code === "validation_failed"
          ? (resolveResult as { errors: string[] }).errors.join("; ")
          : (resolveResult as { error: string }).error;
        errors.push(`${pod.id}.${member.id}: agent_ref resolution failed: ${msg}`);
        continue;
      }

      // Import collisions as warnings (non-fatal)
      for (const col of resolveResult.collisions) {
        if (col.sources.length >= 2) {
          const hasBase = col.sources.some((s) => s.qualifiedId === col.resourceId);
          if (hasBase) {
            warnings.push(`${pod.id}.${member.id}: base/import collision in ${col.category} on "${col.resourceId}"`);
          }
          // import/import collisions will be caught by profile resolver below
        }
      }

      // Agent spec advisories (non-blocking): the base spec's and each import's, one warning each.
      warnings.push(...agentSpecAdvisoryWarnings(`${pod.id}.${member.id}`, resolveResult));

      // Resolve profile via resolveNodeConfig
      const ctx: ResolutionContext = {
        baseSpec: resolveResult.resolved,
        importedSpecs: resolveResult.imports,
        collisions: resolveResult.collisions,
        profileName: member.profile,
        specRoot: preflightCtx.rigRoot,
        cwdOverride: preflightCtx.cwdOverride,
        plannedProjectRoots: preflightCtx.plannedProjectRoots,
        skillsRoot: preflightCtx.skillsRoot,
        systemSkills: preflightCtx.systemSkills,
        systemWorldError: preflightCtx.systemWorldError,
        member,
        pod,
        rig: rigSpec,
      };
      const configResult = await resolveNodeConfigAsync(ctx);
      if (!configResult.ok) {
        for (const err of configResult.errors) {
          errors.push(`${pod.id}.${member.id}: ${err}`);
        }
        continue;
      }

      const seatEnv = mergeSeatEnv(rigSpec.env, member.env, preflightCtx.envOverride && withoutRuntimeHomes(preflightCtx.envOverride));
      if (member.runtime === "codex") loginTargets.push({ label: `${pod.id}.${member.id}`, env: seatEnv });
      // No session follows a materialize-only preflight, so there's no launch to warn about.
      if (member.runtime === "codex" && !preflightCtx.materializeOnly) warnRigReach(`${pod.id}.${member.id}`, member.codexPermissions, configResult.config.cwd, warnings, seatEnv);

      // Managed Claude activity-hook delivery preflight (NONFATAL): when a claude-code member
      // selects the claude_activity_hooks resource, verify the daemon can actually deliver
      // (relay asset present + canonical manifest yields >= 1 relay event) using the SHARED
      // validation the adapter uses. A delivery gap is a warning, never a gate — rig up
      // proceeds without activity tracking for that seat rather than failing.
      if (member.runtime === "claude-code") {
        const selectsActivityHooks = configResult.config.selectedResources.runtimeResources.some(
          (qr) => (qr.resource as { type?: string }).type === CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE,
        );
        if (selectsActivityHooks) {
          const relayPath = preflightCtx.claudeActivityAssets?.relayPath ?? DEFAULT_ACTIVITY_RELAY_PATH;
          const manifestPath = preflightCtx.claudeActivityAssets?.manifestPath ?? DEFAULT_CLAUDE_HOOKS_MANIFEST_PATH;
          const delivery = validateClaudeActivityHookDelivery(preflightCtx.fsOps, relayPath, manifestPath);
          if (!delivery.deliverable) {
            const reason = !delivery.relaySourceOk
              ? "activity-relay asset missing"
              : "canonical claude.json hook manifest missing, unreadable, or has no relay events";
            warnings.push(`${pod.id}.${member.id}: managed Claude activity hooks cannot be delivered (${reason}); rig up continues without activity tracking for this seat`);
          }
        }
        // A Claude seat whose profile doesn't select openrig-core launches without OpenRig's skills (NONFATAL). No
        // session follows a materialize-only preflight, so there's no launch to warn about.
        const noCore = preflightCtx.materializeOnly ? null
          : missingCorePluginWarning(`${pod.id}.${member.id}`, member.profile, resolveResult, configResult.config.selectedResources);
        if (noCore) warnings.push(noCore);
      }

      // Check runtime: a built-in, or a community harness whose preset is installed and usable.
      if (!SUPPORTED_RUNTIMES.has(member.runtime)) {
        const app = loadCommunityHarnessPreset(member.runtime);
        if (!app.ok) {
          errors.push(`${pod.id}.${member.id}: unsupported runtime "${member.runtime}": ${app.kind === "missing" ? "it isn't built in, and " : ""}${app.message}`);
        } else if (member.launchWrapper?.length && app.preset.runner && !app.preset.launchWrapper) {
          errors.push(`${pod.id}.${member.id}: ${unsupportedCommunityRunnerLaunchWrapperMessage(member.runtime)}`);
        }
      }

      // Check cwd (required, already validated by RigSpec schema, but double-check)
      if (!member.cwd) {
        errors.push(`${pod.id}.${member.id}: cwd is required`);
      }
      const cwdError = getOpenRigInstallCwdError(configResult.config.cwd, preflightCtx.cwdOverride);
      if (cwdError) {
        errors.push(`${pod.id}.${member.id}: ${cwdError}`);
      }
      if (isLaunchWrapperRuntime(member.runtime) && member.launchWrapper && member.launchWrapper.length > 0) {
        try {
          resolveLaunchWrapperArgv(member.launchWrapper, process.env.PATH ?? "", process.cwd());
        } catch (err) {
          errors.push(`${pod.id}.${member.id}: ${(err as Error).message}`);
        }
      }
    }
  }

  // OPR.0.3.4.7 — Codex profile-LOAD probe, integrated into preflight.
  // Runs only when exec is provided and the sync checks passed.
  if (errors.length === 0 && preflightCtx.exec) {
    const profileErrors = await verifyCodexProfiles(rigSpec, preflightCtx.exec);
    errors.push(...profileErrors);
    // The daemon's PATH may differ from the pane's login-shell PATH.
    const piErrors = await verifyPiRuntimeAvailable(rigSpec, preflightCtx.exec, warnings);
    errors.push(...piErrors);
    errors.push(...await verifyOmpRuntimeAvailable(rigSpec, preflightCtx.exec));
    if (errors.length === 0 && !preflightCtx.materializeOnly) await warnRigLoginPath(loginTargets, preflightCtx.exec, warnings);
  }

  // §6 RECONCILIATION — WARNING EMISSION ORDER (PM ruling 2026-08-05): ACTIVITY-HOOK-FIRST,
  // POLICY-APPENDED. Fold-order = emission-order — main is the restack's fixed base and its
  // already-folded managed-activity-hook warnings are the floor (emitted above during the checks);
  // the incoming restacked permission-policy discovery warnings APPEND after here, matching the
  // mechanical grain of the rebase + the gates-first discipline, and keeping the 0.5.0 train's
  // existing warning content byte-stable under the restack (the actual stability invariant — npm
  // compatibility is NOT implicated either way: what is live on npm is the POLICY chain cut from
  // 0.4.7, the activity-hook content is unshipped local 0.5.0 work, so neither ordering existed
  // anywhere before this merge; this pin freezes the merged order).
  // SEMANTIC FENCE: this order is PRESENTATION ONLY. Any consumer that treats the first warning as
  // higher-priority is a FINDING, not an ordering input — the pin freezes presentation, never semantics.
  warnings.push(...permissionPolicyDiscoveryWarnings(rigSpec, preflightCtx));
  return { ready: errors.length === 0, errors, warnings };
}

/** A Codex seat whose declared sandbox can't read what rig needs, or has network off, can't take its tasks; say so, and
 *  launch as written. */
function warnRigReach(label: string, permissions: CodexMemberPermissions | undefined, cwd: string | undefined, warnings: string[], env?: SeatEnv): void {
  if (!permissions) return;
  try {
    const gap = codexRigReach(permissions, { ...seatRigReachPaths(env), cwd });
    if (gap) warnings.push(codexRigReachWarning(label, gap));
  } catch {
    // Advisory only, as in the setter: a lookup that throws must not become a preflight error, nor read as covered.
    warnings.push(`${label}: rig read coverage for this seat's codex_permissions could not be checked. The launch continues with the permissions as written; run rig whoami inside the seat to check.`);
  }
}

const CORE_PLUGIN_ID = "openrig-core";

/** OpenRig's operating skills reach a Claude Code seat only through the openrig-core plugin its profile selects (a Codex
 *  seat gets them without one). A Claude seat whose profile selects no plugin by that name, and none at the copy under the
 *  OpenRig home, is named with its agent spec file, its profile and the plugins line that selects it. The selection stays
 *  as written: nothing is added to the seat. */
function missingCorePluginWarning(label: string, profileName: string,
  agent: { resolved: ResolvedAgentSpec; imports: ResolvedAgentSpec[] }, selected: ResolvedResources): string | null {
  const isCore = (id: string, path: string) => id === CORE_PLUGIN_ID || selectedCorePluginDir([path]) !== undefined;
  const paths = selectedPluginPaths(selected);
  if (selected.plugins.some((plugin, at) => isCore(plugin.resource.id, paths[at]!))) return null;
  // The name the profile can select it by: the spec's own resource, else an import's (qualified), else a new one to declare.
  const declaredIn = (spec: ResolvedAgentSpec) => (spec.spec.resources.plugins ?? [])
    .find((plugin) => isCore(plugin.id, resolvePluginPath(plugin.source.path, spec.sourcePath)));
  const own = declaredIn(agent.resolved);
  let name = own?.id;
  for (const imported of own ? [] : agent.imports) {
    const found = declaredIn(imported);
    if (found) { name = `${imported.spec.name}:${found.id}`; break; }
  }
  // A wrapper spec adds to its stock spec's profile under adds.uses.
  const wrapper = agent.resolved.wrapped !== undefined;
  const profile = agent.resolved.spec.profiles[profileName];
  const current = (wrapper ? profile?.adds?.plugins : profile?.uses.plugins) ?? [];
  const line = `plugins: [${[...current, name ?? CORE_PLUGIN_ID].join(", ")}]`;
  const declare = name ? ""
    : `, and add this entry under resources.plugins: - { id: ${CORE_PLUGIN_ID}, source: { kind: local, path: "openrig-home:plugins/${CORE_PLUGIN_ID}" } }`;
  return `${label}: this Claude Code seat starts without OpenRig's operating skills, because profile "${profileName}" in `
    + `${nodePath.join(agent.resolved.sourcePath, "agent.yaml")} doesn't select the ${CORE_PLUGIN_ID} plugin. To add them, use this line `
    + `for profiles.${profileName}.${wrapper ? "adds.uses" : "uses"}.plugins in that file: ${line}${declare}. The seat starts anyway.`;
}

/** A Codex login-shell lookup for each distinct declared seat environment, advisory only.
 * No profile output or environment values are included in the warning. */
async function warnRigLoginPath(targets: Array<{ label: string; env: SeatEnv }>, exec: ExecFn, warnings: string[]): Promise<void> {
  const checks = new Map<string, string[]>();
  for (const { label, env } of targets) {
    const shell = env.SHELL || process.env.SHELL || "/bin/sh";
    const assignments = Object.keys(env).sort().map(key => shellQuote(`${key}=${env[key]}`));
    const command = `/usr/bin/env ${[...assignments, shellQuote(shell)].join(" ")}${RIG_LOGIN_PATH_CHECK}`;
    const labels = checks.get(command) ?? [];
    labels.push(label); checks.set(command, labels);
  }
  for (const [command, labels] of checks) {
    try { await exec(command); }
    catch {
      warnings.push(`${labels.join(", ")}: login-shell PATH check could not confirm 'rig'; launch continues. For tarball/manual Node, put its bin directory on PATH in ~/.profile (or the login file your shell reads), then check: bash -lc 'command -v node rig'.`);
    }
  }
}

/**
 * OPR.0.4.6.PI1 FR-1 — async post-preflight probe: when the spec declares any
 * `runtime: "pi"` member, verify the `pi` binary answers `pi --version`.
 * A daemon-side not-found is advisory: the pane may resolve Pi on its own PATH.
 * Version and probe failures are advisory, with bounded diagnostics.
 */
export async function verifyPiRuntimeAvailable(
  rigSpec: PodRigSpec,
  exec: ExecFn,
  warnings: string[] = [],
): Promise<string[]> {
  const hasPiMember = (rigSpec.pods ?? []).some((pod: RigSpecPod) =>
    (pod.members ?? []).some((member: RigSpecPodMember) => member.runtime === "pi"),
  );
  if (!hasPiMember) return [];
  try {
    warnings.push(piVersionNotice(await exec(RUNTIME_COMMANDS["pi"]!)));
    return [];
  } catch (err) {
    return piAvailabilityFailure(err, warnings);
  }
}

function piAvailabilityFailure(err: unknown, warnings: string[]): string[] {
  const timedOut = runtimeProbeTimeout(err);
  if (timedOut) {
    warnings.push(timedOut);
    return [];
  }
  const detail = runtimeProbeFailure(err);
  if (detail === "ENOENT" || detail.includes("executable not found on PATH")) {
    warnings.push(`Pi was not found on the daemon's PATH ('pi --version': ${detail}). The pane's shell may have a different PATH; launch will check Pi there. If it also cannot find Pi, install @earendil-works/pi-coding-agent and check 'command -v pi' in that shell.`);
    return [];
  }
  warnings.push(`Pi version unknown ('pi --version' failed: ${detail}); launch continues. Check 'pi --version' in the pane's shell. If Pi is not installed, install @earendil-works/pi-coding-agent and ensure 'pi' is on PATH.`);
  return [];
}

/** Probe only OMP seats. An OMP spec must never depend on the Pi binary. */
export async function verifyOmpRuntimeAvailable(rigSpec: PodRigSpec, exec: ExecFn): Promise<string[]> {
  if (!rigSpec.pods.some((pod) => pod.members.some((member) => member.runtime === "omp" || member.runtime === "omp-tui"))) return [];
  try {
    await exec(RUNTIME_COMMANDS["omp"]!);
    return [];
  } catch (err) {
    const timedOut = runtimeProbeTimeout(err);
    if (timedOut) return [timedOut];
    return [`Runtime "omp" not available ('omp --version' failed: ${runtimeProbeFailure(err)}). If OMP is not installed, install Oh My Pi and ensure 'omp' is on PATH.`];
  }
}

/**
 * OPR.0.3.4.7 — async post-preflight probe: verify Codex profile-v2 LOADS
 * for all Codex nodes with a non-empty codex_config_profile. Called AFTER
 * the synchronous preflight passes (codex --version already verified).
 * Returns errors to append to the preflight result; empty = all profiles load.
 */
export async function verifyCodexProfiles(
  rigSpec: PodRigSpec,
  exec: (cmd: string) => Promise<string>,
): Promise<string[]> {
  const { verifyCodexProfileLoads } = await import("./codex-profile-preflight.js");
  const errors: string[] = [];
  const checkedProfiles = new Set<string>();
  for (const pod of rigSpec.pods) {
    for (const member of pod.members) {
      if (member.runtime !== "codex") continue;
      const profile = member.codexConfigProfile?.trim();
      if (!profile) continue;
      if (checkedProfiles.has(profile)) continue;
      checkedProfiles.add(profile);
      const result = await verifyCodexProfileLoads(profile, exec);
      if (!result.ok) {
        errors.push(`${pod.id}.${member.id}: ${result.error}${result.migrationHint ? ` Fix: ${result.migrationHint}` : ""}`);
      }
    }
  }
  return errors;
}
