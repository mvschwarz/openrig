import { buildSessionIdentityAction } from "./session-identity-action.js";
import { seatStorageKey } from "./seat-storage-key.js";
import { isEscalationTargetRef } from "./escalation-target-ref.js";
import { readClaudeDeniedMcpServersForLaunch } from "./claude-denied-mcp-servers.js";
import { reconcileAppOwnersAtLaunch } from "./seat-skill-apply.js";
import { appAssignedTo } from "./studio-app-skills.js";
import { resourceDirectoryPath } from "./resource-directory-name.js";
import { isLaunchWrapperRuntime, sameLaunchWrapper } from "./launch-wrapper.js";
import { effectiveProcessLimits } from "./process-limits.js";
import { memberPoolBlock, storedPoolAdvisories } from "./seat-pool-spec.js";
import nodePath from "node:path";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { effortPrecedence, readSeatEffort } from "./seat-effort.js";
import type Database from "better-sqlite3";
import {
  resolvePermissionPolicyAttachment,
  resolvePermissionPolicyRefValue,
  type ResolvedPolicyAttachment,
} from "./permission-policy/policy-ref.js";
import type { RigRepository, RigStartupLayers } from "./rig-repository.js";
import { checkRunningNameGuard, confirmStoppedGenerations, makeRunningSessionCounter } from "./running-name-guard.js";
import type { SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import type { NodeLauncher } from "./node-launcher.js";
import type { PreflightSpecContext, RigSpecPreflight } from "./rigspec-preflight.js";
import { deriveCanonicalSessionName, validateSessionComponents } from "./session-name.js";
import { LegacyRigSpecSchema as RigSpecSchema } from "./rigspec-schema.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { LegacyRigSpecCodec as RigSpecCodec } from "./rigspec-codec.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import type { LegacyRigSpec as RigSpec, LegacyRigSpecEdge as RigSpecEdge, InstantiateOutcome, InstantiateResult } from "./types.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { resolveLaunchCwd, ProjectCwdError } from "./cwd-resolution.js";
import type { RecordCreated } from "./operation-correlation.js";
import { markRigBuilding, unmarkRigBuilding } from "./rigs-being-built.js";
import { computeLaunchOrder, computePodLaunchOrder } from "./launch-order.js";

/** Compare installed templates by physical location, keeping absolute spelling for paths not yet present. */
function rigSpecRoot(path: string): string {
  try { return realpathSync.native(path); }
  catch { return nodePath.resolve(path); }
}

/** Two process-limit values are the same request: none, `{}` and undefined all mean no limit. */
function sameProcessLimits(a: { tasksMax?: number; memoryMax?: number } | null | undefined,
  b: { tasksMax?: number; memoryMax?: number } | null | undefined): boolean {
  return (a?.tasksMax ?? null) === (b?.tasksMax ?? null) && (a?.memoryMax ?? null) === (b?.memoryMax ?? null);
}

interface RigInstantiatorDeps {
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  nodeLauncher: NodeLauncher;
  preflight: RigSpecPreflight;
  tmuxAdapter?: import("../adapters/tmux.js").TmuxAdapter;
}

export class RigInstantiator {
  readonly db: Database.Database;
  private rigRepo: RigRepository;
  private sessionRegistry: SessionRegistry;
  private eventBus: EventBus;
  private nodeLauncher: NodeLauncher;
  private preflight: RigSpecPreflight;
  private tmuxAdapter?: import("../adapters/tmux.js").TmuxAdapter;

  constructor(deps: RigInstantiatorDeps) {
    if (deps.db !== deps.rigRepo.db) {
      throw new Error("RigInstantiator: rigRepo must share the same db handle");
    }
    if (deps.db !== deps.sessionRegistry.db) {
      throw new Error("RigInstantiator: sessionRegistry must share the same db handle");
    }
    if (deps.db !== deps.eventBus.db) {
      throw new Error("RigInstantiator: eventBus must share the same db handle");
    }
    if (deps.db !== deps.nodeLauncher.db) {
      throw new Error("RigInstantiator: nodeLauncher must share the same db handle");
    }
    if (deps.db !== deps.preflight.db) {
      throw new Error("RigInstantiator: preflight must share the same db handle");
    }

    this.db = deps.db;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.eventBus = deps.eventBus;
    this.nodeLauncher = deps.nodeLauncher;
    this.preflight = deps.preflight;
    this.tmuxAdapter = deps.tmuxAdapter;
  }

  async instantiate(spec: RigSpec, opts?: { nonInterruptive?: boolean; env?: SeatEnv; recordCreated?: RecordCreated }): Promise<InstantiateOutcome> {
    // 1. Validate
    const raw = RigSpecCodec.parse(RigSpecCodec.serialize(spec));
    const validation = RigSpecSchema.validate(raw);
    if (!validation.valid) {
      return { ok: false, code: "validation_failed", errors: validation.errors };
    }

    // 1b. S5b running-name guard (OPR.0.5.4.11) — the ONE guard shared by every
    // instantiator create path, before any preflight/create/launch spend. A
    // RUNNING same-name rig gets the teaching refusal (preflight's blunt
    // name-exists check downstream still owns the all-stopped case on this path).
    const nameGuard = checkRunningNameGuard({
      findRigsByName: (n) => this.rigRepo.findRigsByName(n),
      countRunningSessions: makeRunningSessionCounter(this.db),
    }, spec.name);
    if (!nameGuard.ok) return nameGuard;

    // 2. Preflight
    const preflightResult = await this.preflight.check(spec, false);
    if (!preflightResult.ready) {
      return { ok: false, code: "preflight_failed", errors: preflightResult.errors, warnings: preflightResult.warnings };
    }

    // 3. Compute launch order BEFORE materialization (detect cycles early)
    let launchOrder: string[];
    try {
      launchOrder = computeLaunchOrder(spec.nodes.map((n) => n.id), spec.edges);
    } catch (err) {
      return {
        ok: false,
        code: "instantiate_error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const instantiateWarnings: string[] = [];
    // 4. Atomic DB materialization: rig + nodes + edges
    let rigId: string;
    const nodeIdMap: Record<string, string> = Object.create(null); // logicalId -> DB id; no prototype, so any id is a plain key
    try {
      const txn = this.db.transaction(() => {
        const rig = this.rigRepo.createRig(spec.name);
        rigId = rig.id;
        opts?.recordCreated?.(rig.id);
        if (opts?.nonInterruptive !== undefined) this.rigRepo.setRigNonInterruptive(rig.id, opts.nonInterruptive);

        for (const specNode of spec.nodes) {
          const node = this.rigRepo.addNode(rig.id, specNode.id, {
            // A seat a spec materializes launches Claude in Claude's own mode by default (migration 214).
            nativePermissionDefault: true,
            role: specNode.role,
            runtime: specNode.runtime,
            model: specNode.model,
            effort: specNode.effort,
            advisor: specNode.advisor,
            claudePermissions: specNode.claudePermissions,
            claudeAutoMode: specNode.claudeAutoMode,
            claudeDenyInsteadOfPrompting: specNode.claudeDenyInsteadOfPrompting,
            claudeDeniedMcpServers: specNode.claudeDeniedMcpServers,
            claudeTokenRef: specNode.claudeTokenRef,
            claudeMcp: specNode.claudeMcp,
            codexPermissions: specNode.codexPermissions,
            launchWrapper: specNode.launchWrapper,
            processLimits: effectiveProcessLimits(specNode.processLimits),
            statuslineThrottle: specNode.statuslineThrottle || null,
            claudeRemoteControl: specNode.claudeRemoteControl ?? null,
            cwd: specNode.cwd,
            surfaceHint: specNode.surfaceHint,
            workspace: specNode.workspace,
            restorePolicy: specNode.restorePolicy,
            packageRefs: specNode.packageRefs,
          });
          nodeIdMap[specNode.id] = node.id;
          opts?.recordCreated?.(rig.id, node.id);
          const defaultWarning = new NativePermissionStore(this.db).recordNewTeamDefault(node.id);
          if (defaultWarning) instantiateWarnings.push(defaultWarning);
        }

        for (const specEdge of spec.edges) {
          this.rigRepo.addEdge(
            rig.id,
            nodeIdMap[specEdge.from]!,
            nodeIdMap[specEdge.to] ?? specEdge.to,
            specEdge.kind
          );
        }
      });
      txn();
    } catch (err) {
      return {
        ok: false,
        code: "instantiate_error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    // 5. Launch nodes in topological order
    const nodeResults: { logicalId: string; status: "launched" | "failed"; error?: string }[] = [];
    const launchedSessionNames: string[] = [];

    for (const logicalId of launchOrder) {
      // A spec launch: the member's declared folder is created if it isn't there yet (createCwd).
      const result = await this.nodeLauncher.launchNode(rigId!, logicalId, { createCwd: true, ...(opts?.env ? { env: opts.env } : {}) });
      if (result.ok) {
        nodeResults.push({ logicalId, status: "launched" });
        launchedSessionNames.push(result.sessionName);
        if (result.warnings?.length) {
          instantiateWarnings.push(...result.warnings);
        }
      } else {
        nodeResults.push({ logicalId, status: "failed", error: result.message });
      }
    }

    // Check for total launch failure — kill orphan sessions and clean up the rig
    const allFailed = nodeResults.every((n) => n.status === "failed");
    if (allFailed && nodeResults.length > 0) {
      const cleanup = async () => {
        this.rigRepo.prepareNodeRemoval(Object.values(nodeIdMap));
        if (this.tmuxAdapter) {
          for (const sessionName of launchedSessionNames) {
            const stopped = await this.tmuxAdapter.killSession(sessionName);
            if (!stopped.ok) return; // Preserve custody when termination was refused/unverified.
          }
        }
        this.rigRepo.deleteRig(rigId!);
      };
      const guard = this.tmuxAdapter?.deliveryGuard;
      if (guard) await guard.lifecycle(Object.values(nodeIdMap), cleanup);
      else await cleanup();
      return {
        ok: false,
        code: "instantiate_error",
        message: `all node launches failed — ${nodeResults.map((n) => `${n.logicalId}: ${n.error ?? "failure reason unavailable"}`).join("; ")}`,
      };
    }

    // 6. Propagate restorePolicy to session metadata (best-effort)
    try {
      for (const specNode of spec.nodes) {
        const restorePolicy = specNode.restorePolicy ?? "resume_if_possible";
        const sessions = this.sessionRegistry.getSessionsForRig(rigId!);
        const nodeDbId = nodeIdMap[specNode.id];
        const session = sessions.find((s) => s.nodeId === nodeDbId);
        if (session) {
          this.db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?")
            .run(restorePolicy, session.id);
        }
      }
    } catch {
      // Best-effort: import succeeded even if restorePolicy propagation fails
    }

    // 6. Emit rig.imported (best-effort)
    try {
      this.eventBus.emit({
        type: "topology.roster_recorded",
        rigId: rigId!,
        intendedNodeIds: Object.values(nodeIdMap),
        source: "materialized_topology",
      });
      this.eventBus.emit({
        type: "rig.imported",
        rigId: rigId!,
        specName: spec.name,
        specVersion: spec.version,
      });
    } catch {
      // Best-effort: import succeeded even if event persistence fails
    }

    return {
      ok: true,
      result: {
        rigId: rigId!,
        specName: spec.name,
        specVersion: spec.version,
        nodes: nodeResults,
        warnings: instantiateWarnings.length > 0 ? instantiateWarnings : undefined,
      },
    };
  }

}

// -- Pod-aware instantiator (AgentSpec reboot) --

import { RigSpecCodec as PodRigSpecCodec } from "./rigspec-codec.js";
import { RigSpecSchema as PodRigSpecSchema, VALID_EDGE_KINDS, poolAdvisories } from "./rigspec-schema.js";
import { refreshRigClaudeManagedBlockFile } from "./claude-managed-block-source.js";
import { rigPreflight, preflightValidatedSpec } from "./rigspec-preflight.js";
import { resolveAgentRef, type AgentResolverFsOps, agentSpecAdvisoryWarnings, specStartupRoot } from "./agent-resolver.js";
import { resolveAdvisorModel, resolveKeepAlive, selectedPluginPaths, type ResolutionResult } from "./profile-resolver.js";
import { resolveNodeConfigAsync, withNodeConfigResolver } from "./profile-resolution-worker.js";
import { resolveStartup } from "./startup-resolver.js";
import { isCommunityHarnessRuntime } from "./built-in-runtimes.js";
import { planProjection, projectionRejections, claudeConflictTargetPath, projectionConflictWarnings, filterProtectedProjections, isClaudeFragmentEntry,
  type ProjectionPlan, type ResolveClaudeFragments } from "./projection-planner.js";
import { ProjectionManifestStore } from "./projection-manifest-store.js";
import { StartupOrchestrator, type StartupResult } from "./startup-orchestrator.js";
import { NativePermissionStore } from "./native-permission-store.js";
import { PodRepository } from "./pod-repository.js";
import { ProviderAccountAssignmentsRepository } from "./provider/provider-account-assignments.js";
import { ProviderAccountRefsRepository, type AccountRef } from "./provider/provider-account-refs.js";
import type { RigSpec as PodRigSpec, RigSpecPod, RigSpecPodMember, SkillResource, StartupAction, StartupFile } from "./types.js";
import type { RuntimeAdapter, NodeBinding, ResolvedStartupFile } from "./runtime-adapter.js";
import { seatSkillsPointerStartupFile } from "./seat-skills-pointer.js";
import { resolveConcreteHint } from "./runtime-adapter.js";
import type { ProcessLimitsMode, SeatProcessLimitsNotice, SeatProcessLimitsProblem, TmuxAdapter } from "../adapters/tmux.js";
/** #3253: a launch's limit outcome: the notice of a recovery that went on, or the problem a refused launch reports. */
type LaunchLimits = SeatProcessLimitsNotice | SeatProcessLimitsProblem;
import { installTopologyDefaults } from "./topology-defaults-installer.js";
import type {
  CompactionStrategy,
  ContinuityPolicyMaterializer,
} from "./continuity-policy-materializer.js";
import { DeclaredWatchdogs, type RetiredDeclaredJob } from "./declared-watchdogs.js";
import { isKeptPluginSkill, type ReconcileSkillLoadoutResult, type SkillLoadout, type SkillLoadoutLocation, type SkillRuntime } from "./skill-catalog.js";
import { claudeSeatSkillsNote, ensureSeatSkillPlugin, seatCatalogKeptNote, seatSkillRejectionNotes, migrateLegacyProjectSkills, refusedSeatSkillsRootForNode, seatSkillLocation, seatSkillPaths, seatSkillPathsForNode, seatSkillPluginDirForNode, writeSeatSkillCatalog, type SeatSkillPaths, type SeatSkillSelection, packagedSeatSkills } from "./seat-skill-storage.js";
import { carrySeatLaunchAdditions, prepareSeatLaunchAdditions, type SeatLaunchAdditionsCarry } from "./seat-launch-additions.js";
import type { SystemWorldResolution } from "./system-world.js";
import type { SeatEnv } from "./seat-env.js";

/** OPR.0.7.0.13: the constant seat-skills pointer, merged into the project's managed guidance for a Codex seat. It
 *  names no seat, path or skill, so pod-mates share one identical block, and it tells a non-OpenRig agent it doesn't
 *  apply. Each seat reads its own list with `rig skill loadout --seat self`. */
export { seatSkillsPointerStartupFile };

function defaultCultureStartupFile(): ResolvedStartupFile {
  const assetsRoot = nodePath.resolve(import.meta.dirname, "../../assets");
  return {
    path: "CULTURE-default.md",
    absolutePath: nodePath.join(assetsRoot, "guidance/CULTURE-default.md"),
    ownerRoot: assetsRoot,
    deliveryHint: "guidance_merge",
    required: true,
    appliesOn: ["fresh_start", "restore"],
  };
}

interface PodInstantiatorDeps {
  db: Database.Database;
  rigRepo: RigRepository;
  podRepo: PodRepository;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  nodeLauncher: NodeLauncher;
  startupOrchestrator: StartupOrchestrator;
  fsOps: AgentResolverFsOps;
  /** §6 reconciliation: main's managed Claude activity-hook delivery asset paths, forwarded to
   *  preflight (defaults to daemon-shipped assets; tests inject fixtures). Restores main's proven
   *  threading, dropped when the restacked 4.8 instantiator won the warnings-site conflicts. */
  claudeActivityAssets?: { relayPath?: string; manifestPath?: string };
  adapters: Record<string, RuntimeAdapter>;
  tmuxAdapter?: TmuxAdapter;
  /** The process census the stopped-generation check reads before it starts an empty tmux server (tests inject one). */
  readProcessCensus?: () => Promise<import("./process-table.js").ProcessTableCensus | null>;
  /** PL-016 Item 4: optional agent-image library so AgentSpec
   *  session_source: mode: agent_image entries can resolve to the
   *  image's resume token. Optional — when absent, agent_image session
   *  source surfaces a structured error at instantiation time. */
  agentImageLibrary?: import("./agent-images/agent-image-library-service.js").AgentImageLibraryService;
  exec?: (cmd: string) => Promise<string>;
  /** OPR.0.5.3.6 — resolves the typed topology.root so a spec's shipped
   *  `topology/` chain-file defaults install at materialization (copy-if-absent,
   *  best-effort). Absent → no defaults install (tests, legacy composition). */
  topologyRootResolver?: () => string;
  /** S15 — whether new seats receive the compact default mental-model pack.
   *  Resolved at materialization so config changes affect future launches. */
  onboardingEnabledResolver?: () => boolean;
  /** S04 — live config resolver for the authoritative managed skill catalog. */
  skillsRootResolver?: () => string;
  /** S05 — selected System World. Resolution failures refuse preflight/launch
   *  rather than falling back to a different system selector. */
  systemWorldResolver?: () => SystemWorldResolution;
  /** S04 — exact-byte catalog projection before a harness starts. Optional
   *  for old tests/embedders; production wires the shared reconciler. */
  /** An installed Studio app's skills now (studio-app-skills.ts appSkillsOf), for its owner on a launching seat. */
  appSkills?: import("./seat-skill-apply.js").AppSkillsResolver;
  skillReconciler?: (input: {
    loadout: SkillLoadout;
    runtime: SkillRuntime;
    cwd: string;
    apply: true;
    topologyOwner?: string;
    /** OPR.0.7.0.13 — keep the loadout in the seat's own storage instead of under the cwd. */
    location?: SkillLoadoutLocation;
  }) => ReconcileSkillLoadoutResult;
  /** S20 P4 — materializes the selected Claude continuity policy by
   *  registering jobs in the existing watchdog engine after startup succeeds. */
  continuityPolicyMaterializer?: Pick<ContinuityPolicyMaterializer, "arm">;
  rosterReadyNotice?: (rigId: string, sessions: string[]) => Promise<string[]>;
  /** #3395: arms one model node's seat-pool job on launch and re-apply; returns the launch warning, or null. Not on a
   *  member add or an expansion: a block stored there arms at the next re-apply or daemon start. */
  seatPoolArm?: (nodeId: string) => string | null;
  /** #4398: the rig's declared watchdogs. A started target's are ensured where its continuity notice is armed, and an
   *  apply retires the declarations its spec dropped. */
  declaredWatchdogs?: Pick<DeclaredWatchdogs, "armForNode" | "retireUndeclared" | "restoreRetired">;
}

export interface MaterializeResult {
  rigId: string;
  specName: string;
  specVersion: string;
  nodes: Array<{ logicalId: string; status: "materialized" }>;
  warnings?: string[];
}

export type MaterializeOutcome =
  | { ok: true; result: MaterializeResult }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "preflight_failed"; errors: string[]; warnings: string[] }
  | { ok: false; code: "target_rig_not_found"; message: string }
  | { ok: false; code: "materialize_conflict"; message: string; existingNodeId?: string }
  | { ok: false; code: "materialize_error"; message: string }
  // S5b (OPR.0.5.4.11) — running-name guard refusal on the CREATE branch only
  // (expand/add_member pass targetRigId and are never guarded here).
  | { ok: false; code: "rig_name_running"; message: string; runningRig: { id: string; name: string; runningSessionCount: number } };

export interface LaunchMaterializedNodeResult {
  logicalId: string;
  nodeId: string;
  status: "launched" | "failed" | "attention_required";
  error?: string;
  sessionName?: string;
  /** #3253: a launch refused for the seat's process limit keeps its own code, whether a retry may pass, and why. */
  code?: string;
  retryable?: boolean;
  processLimits?: LaunchLimits;
}

export type LaunchMaterializedOutcome =
  | { ok: true; result: { nodes: LaunchMaterializedNodeResult[]; warnings?: string[] } }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "target_rig_not_found"; message: string };

/** A pod-local edge declared alongside an added member (from/to are member ids
 *  within the pod; resolved against the new member + existing pod-mates). */
export interface AddMemberEdge {
  from: string;
  to: string;
  kind: string;
}

export interface AddMemberResult {
  podId: string;
  podNamespace: string;
  node: {
    logicalId: string;
    nodeId: string;
    status: "launched" | "failed" | "attention_required";
    error?: string;
    sessionName?: string;
  };
  /** Pod-local edges persisted with the add (empty when none declared). The
   *  endpoints are qualified logical ids. Edges carry no runtime behavior yet
   *  (OPR.0.3.3.24 fence) - they record declared topology intent. */
  edges: Array<{ from: string; to: string; kind: string }>;
  warnings?: string[];
  /** A fork's copy of its source seat's launch additions (OPR.0.7.0.9). */
  launchAdditions?: SeatLaunchAdditionsCarry;
}

/**
 * Outcome of the `add_member` converge op (OPR.0.3.3.24). Mirrors the
 * MaterializeOutcome error vocabulary where it overlaps (validation_failed /
 * preflight_failed) and adds the add-member-specific honest codes
 * (rig_not_found / pod_not_found / member_conflict / edge_unresolved). Every
 * failure carries a human-actionable message or error list (the 3-part
 * honest-error contract that the converge interface surfaces to CLI + MCP).
 */
export type AddMemberOutcome =
  | { ok: true; result: AddMemberResult }
  | { ok: false; code: "rig_not_found"; message: string }
  | { ok: false; code: "pod_not_found"; message: string }
  | { ok: false; code: "member_conflict"; message: string; existingNodeId?: string }
  | { ok: false; code: "edge_unresolved"; message: string }
  | { ok: false; code: "materialize_error"; message: string }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "preflight_failed"; errors: string[]; warnings: string[] };

/**
 * Pod-aware rig instantiator. Creates pods, nodes, edges, and runs
 * startup orchestration per node with resolved agent specs.
 */
/** #141: rig names with a YAML import in progress, per daemon database. */
const importsInFlight = new WeakMap<Database.Database, Set<string>>();

/** #141: the same-name rigs changed between the stopped check and the create transaction. */
class GenerationChanged extends Error {
  constructor(name: string) {
    super(`The rigs named "${name}" changed while this import was checking them. Nothing was created; retry the import.`);
  }
}

/** Worker failures must reach the existing member-failure cleanup and retry refusal paths. */
function failedLaunchResolution(error: unknown): ResolutionResult {
  return { ok: false, errors: [`Profile resolution failed: ${String(error)}`] };
}

export class PodRigInstantiator {
  readonly db: Database.Database;
  private deps: PodInstantiatorDeps;

  constructor(deps: PodInstantiatorDeps) {
    if (deps.db !== deps.rigRepo.db) throw new Error("PodRigInstantiator: rigRepo must share the same db handle");
    if (deps.db !== deps.sessionRegistry.db) throw new Error("PodRigInstantiator: sessionRegistry must share the same db handle");
    if (deps.db !== deps.eventBus.db) throw new Error("PodRigInstantiator: eventBus must share the same db handle");
    if (deps.db !== deps.nodeLauncher.db) throw new Error("PodRigInstantiator: nodeLauncher must share the same db handle");
    this.db = deps.db;
    this.deps = deps;
  }

  /** Slice 16: the skill-catalog context a launch resolves with, so a runtime switch's target materials match it. */
  runtimeSwitchMaterialContext(): { skillsRoot?: string; systemSkills?: string[]; systemWorldError?: string } {
    return { skillsRoot: this.resolveSkillsRoot(), ...this.systemWorldResolutionContext() };
  }

  /** One configured catalog root for preflight, materialization, and launch. */
  resolveSkillsRoot(): string | undefined {
    return this.deps.skillsRootResolver?.();
  }

  private systemWorldResolutionContext(): { systemSkills?: string[]; systemWorldError?: string } {
    const resolution = this.deps.systemWorldResolver?.();
    if (!resolution) return {};
    if (!resolution.ok) return { systemWorldError: resolution.error.message };
    return { systemSkills: resolution.manifest?.skills ?? [] };
  }

  private inheritedPermissionPolicy(targetRigId: string | undefined): PreflightSpecContext["inheritedPermissionPolicy"] {
    if (!targetRigId) return undefined;
    const provenance = this.deps.rigRepo.getRigPolicyProvenance(targetRigId);
    if (!provenance?.rigRef) return undefined;
    return {
      ref: provenance.rigRef,
      origin: provenance.origin,
      launchPosture: provenance.launchPosture,
      ...(provenance.resolvedTarget ? { resolvedTarget: provenance.resolvedTarget } : {}),
      ...(provenance.declaringDir ? { declaringDir: provenance.declaringDir } : {}),
    };
  }

  async materialize(
    rigSpecYaml: string,
    rigRoot: string,
    opts?: { targetRigId?: string; suppressSummaryEvent?: boolean; cwdOverride?: string; recordCreated?: RecordCreated },
  ): Promise<MaterializeOutcome> {
    let raw: unknown;
    try {
      raw = PodRigSpecCodec.parse(rigSpecYaml);
    } catch (err) {
      return { ok: false, code: "validation_failed", errors: [(err as Error).message] };
    }

    const targetRig = opts?.targetRigId ? this.deps.rigRepo.getRig(opts.targetRigId) : null;
    if (opts?.targetRigId && !targetRig) {
      return { ok: false, code: "target_rig_not_found", message: `Rig "${opts.targetRigId}" not found` };
    }

    const validation = PodRigSpecSchema.validate(raw, {
      externalQualifiedIds: targetRig?.nodes.map((node) => node.logicalId),
    });
    if (!validation.valid) {
      return { ok: false, code: "validation_failed", errors: validation.errors };
    }

    const rigSpec = PodRigSpecSchema.normalize(raw as Record<string, unknown>);
    const preflight = await rigPreflight({
      rigSpecYaml,
      rigRoot,
      cwdOverride: opts?.cwdOverride,
      fsOps: this.deps.fsOps,
      skillsRoot: this.resolveSkillsRoot(),
      ...this.systemWorldResolutionContext(),
      rigNameOverride: targetRig?.rig.name,
      externalQualifiedIds: targetRig?.nodes.map((node) => node.logicalId),
      inheritedPermissionPolicy: this.inheritedPermissionPolicy(opts?.targetRigId),
      // No session follows a materialize; `rig adopt` binds sessions already running under their own names.
      materializeOnly: true,
      exec: this.deps.exec,
      claudeActivityAssets: this.deps.claudeActivityAssets, // §6: restore main's activity-hook asset threading
    });
    if (!preflight.ready) {
      return { ok: false, code: "preflight_failed", errors: preflight.errors, warnings: preflight.warnings };
    }

    // OPR.0.3.3.24: parse/validate/preflight is the separable FRONT-END; the
    // persistence CORE (createPod + create-node + edges + events, in one tx)
    // takes the already-parsed+validated spec so `expand` and the `add_member`
    // converge op compose it WITHOUT fabricating a synthetic rig spec.
    return this.materializeValidatedSpec(rigSpec, rigRoot, preflight.warnings, { ...opts, materializeOnly: true });
  }

  /**
   * materialize with a STRUCTURED front (OPR.0.3.3.24): the YAML-free sibling of
   * materialize(). Runs the SAME front-end (validate + preflight, via the
   * preflight CORE using this adapter's fsOps) on an already-built raw spec
   * OBJECT, then the persistence core - so `expand` (and the add_member op) drop
   * the synthetic-spec YAML round-trip. Byte-identical to materialize(yaml): same
   * validate(externalQualifiedIds), same preflight checks, same MaterializeOutcome
   * error codes (validation_failed / preflight_failed / target_rig_not_found /
   * materialize_conflict). fsOps stays encapsulated here (the expansion service
   * has none) - this wrapper is mechanics only, no behaviour/layering change.
   */
  async materializeStructured(
    raw: unknown,
    rigRoot: string,
    opts?: { targetRigId?: string; suppressSummaryEvent?: boolean; cwdOverride?: string },
  ): Promise<MaterializeOutcome> {
    const targetRig = opts?.targetRigId ? this.deps.rigRepo.getRig(opts.targetRigId) : null;
    if (opts?.targetRigId && !targetRig) {
      return { ok: false, code: "target_rig_not_found", message: `Rig "${opts.targetRigId}" not found` };
    }

    const validation = PodRigSpecSchema.validate(raw, {
      externalQualifiedIds: targetRig?.nodes.map((node) => node.logicalId),
    });
    if (!validation.valid) {
      return { ok: false, code: "validation_failed", errors: validation.errors };
    }

    const rigSpec = PodRigSpecSchema.normalize(raw as Record<string, unknown>);
    const preflight = await preflightValidatedSpec(rigSpec, {
      rigRoot,
      cwdOverride: opts?.cwdOverride,
      fsOps: this.deps.fsOps,
      skillsRoot: this.resolveSkillsRoot(),
      ...this.systemWorldResolutionContext(),
      rigNameOverride: targetRig?.rig.name,
      inheritedPermissionPolicy: this.inheritedPermissionPolicy(opts?.targetRigId),
      exec: this.deps.exec,
      claudeActivityAssets: this.deps.claudeActivityAssets, // §6: restore main's activity-hook asset threading
    });
    // #3395: the pool advisories join this launch path's warnings once (the structured preflight does not add them)
    const warnings = [...preflight.warnings, ...poolAdvisories(raw)];
    if (!preflight.ready) {
      return { ok: false, code: "preflight_failed", errors: preflight.errors, warnings };
    }
    // A pod added to a running rig inherits the rig's layers; stop before it exists if a required one is gone,
    // when at least one added member reads startup files.
    if (opts?.targetRigId && targetRig && rigSpec.pods.some((pod) => pod.members.some((m) => this.runtimeTakesStartupFiles(m.runtime)))) {
      const missingInherited = this.inheritedStartupFileErrors(opts.targetRigId, targetRig.rig.name);
      if (missingInherited.length > 0) {
        return { ok: false, code: "preflight_failed", errors: missingInherited, warnings };
      }
    }

    return this.materializeValidatedSpec(rigSpec, rigRoot, warnings, opts);
  }

  /** A Claude seat added to a rig with a Claude account assignment starts on that account, not the default login: its
   * first launch may already be handing it work. A token the member names itself wins, and so does a config dir its own
   * `env:` names (an absolute CLAUDE_CONFIG_DIR is its own account, which the plan keeps as a seat override). Sets the
   * token on each such member and returns the account it took, for recordStartedOnAccount. */
  private takeRigClaudeAccount(rigId: string, rigSpec: PodRigSpec): Map<RigSpecPodMember, AccountRef> {
    const taken = new Map<RigSpecPodMember, AccountRef>();
    const members = rigSpec.pods.flatMap((pod) => pod.members).filter((member) => member.runtime === "claude-code" && member.claudeTokenRef === undefined
      && !(member.env?.CLAUDE_CONFIG_DIR && nodePath.isAbsolute(member.env.CLAUDE_CONFIG_DIR)));
    if (members.length === 0) return taken;
    const assigned = new ProviderAccountAssignmentsRepository(this.db).intent(rigId, "claude");
    const account = assigned ? new ProviderAccountRefsRepository(this.db).get("claude", assigned.label) : null;
    if (!account?.file) return taken;
    for (const member of members) {
      member.claudeTokenRef = { label: account.label, tokenFile: account.file, ...(account.kind === "claude_api_key_file" ? { kind: "api-key" as const } : {}) };
      taken.set(member, account);
    }
    return taken;
  }

  /** A seat that took its token from the rig's assignment is recorded as an apply records a seat it put on the account:
   * the plan then reads it as following the assignment, and a later assignment to another account moves it too. */
  private recordStartedOnAccount(rigId: string, nodeId: string, seat: string, account: AccountRef): void {
    new ProviderAccountAssignmentsRepository(this.db).saveResult({ rigId, provider: "claude", nodeId, seat, label: account.label, kind: "unchanged",
      detail: `started on ${account.label}`, recovery: null, activity: "unknown", at: new Date().toISOString(),
      applied: { file: account.file, fileKind: account.kind === "claude_api_key_file" ? "api-key" : "token", codexHome: null, codexLogin: null,
        account: { kind: account.kind, file: account.file, codexHome: null, login: null } } });
  }

  /**
   * materialize CORE (OPR.0.3.3.24): the persistence body of materialize, taking
   * an already-parsed + validated + preflighted PodRigSpec. Creates pods +
   * member nodes (via the create-node primitive) + edges + events in one
   * transaction. Parse/validate/preflight is the caller's separable front-end
   * (materialize() for YAML; expand/add_member build + validate a structured
   * spec). This is the cut that lets `expand` drop its synthetic-spec hack and
   * `add_member` reuse the exact create path — create+launch only, no identity
   * migration.
   */
  async materializeValidatedSpec(
    rigSpec: PodRigSpec,
    rigRoot: string,
    preflightWarnings: string[],
    opts?: {
      targetRigId?: string;
      suppressSummaryEvent?: boolean;
      cwdOverride?: string;
      /** S9: ordinary member growth targets this already-persisted pod. */
      existingPodNamespace?: string;
      recordCreated?: RecordCreated;
      /** No session follows (`rig adopt` binds sessions already running on their own login). */
      materializeOnly?: boolean;
    },
  ): Promise<MaterializeOutcome> {
    const persistedEvents: Array<ReturnType<EventBus["persistWithinTransaction"]>> = [];
    const nodeResults: Array<{ logicalId: string; status: "materialized" }> = [];
    if (opts?.targetRigId && rigSpec.watchdogs?.length) {
      preflightWarnings.push(`watchdogs: ${rigSpec.watchdogs.map((w) => w.id).join(", ")} not applied: adding to an existing rig keeps the rig's own watchdogs; declare them in the rig's spec`);
    }

    // S5b running-name guard (OPR.0.5.4.11) — CREATE branch only: an expansion
    // (targetRigId) adds to an existing rig and never mints a name, so the
    // guard must not fire there.
    if (!opts?.targetRigId) {
      const nameGuard = checkRunningNameGuard({
        findRigsByName: (n) => this.deps.rigRepo.findRigsByName(n),
        countRunningSessions: makeRunningSessionCounter(this.db),
      }, rigSpec.name);
      if (!nameGuard.ok) return nameGuard;
    }

    // Seats added to an existing rig (rig add, expand, grow) start on the rig's Claude account assignment. A
    // materialize-only add (rig adopt) binds a process already running on whatever login it has, so it takes none.
    const assignedAccounts = opts?.targetRigId && !opts.materializeOnly ? this.takeRigClaudeAccount(opts.targetRigId, rigSpec) : new Map<RigSpecPodMember, AccountRef>();

    try {
      let materializedRigId = opts?.targetRigId ?? "";
      const tx = this.db.transaction(() => {
        if (!materializedRigId) {
          const rig = this.deps.rigRepo.createRig(rigSpec.name);
          materializedRigId = rig.id;
          persistedEvents.push(this.deps.eventBus.persistWithinTransaction({ type: "rig.created", rigId: materializedRigId }));
        }
        opts?.recordCreated?.(materializedRigId);

        // PL-007: persist the rig's typed workspace block when declared.
        if (rigSpec.workspace) {
          this.deps.rigRepo.setRigWorkspace(materializedRigId, rigSpec.workspace);
        }
        // #25: the Claude managed-block destination is rig-row state (both persist sites).
        if (rigSpec.managedBlocks?.["claude-code"]) {
          this.deps.rigRepo.setRigClaudeManagedBlockFile(materializedRigId, rigSpec.managedBlocks["claude-code"]);
        }
        // The rig's culture and startup layers, for seats added later (both rig-create sites; an expansion keeps them).
        if (!opts?.targetRigId) this.persistRigStartupLayers(materializedRigId, rigSpec, rigRoot);
        // #80: the rig's seat grouping, read at each seat launch (both pod-aware rig-create sites; an expansion keeps it).
        if (!opts?.targetRigId) this.persistRigSeatSlice(materializedRigId, rigSpec, rigRoot);
        // #4398: both pod-aware rig-create sites; an expansion keeps the rig's own list.
        if (!opts?.targetRigId) this.persistRigWatchdogs(materializedRigId, rigSpec);

        // OPR.0.4.8.3 Seam B: persist the rig-level permission_policy REF (raw, like role) —
        // this is ONE of TWO rig-persist sites (materializeValidatedSpec + instantiate); missing
        // either drops the rig ref on that path (map correction, independently verified).
        // Guard-F1: the RESOLVED rig attachment persists too (declaringDir = THIS rigRoot,
        // the original declaring RigSpec dir) — restart-complete for organic seats,
        // add-member under a different root, and successor continuity. STRICT (load-bearing).
        if (rigSpec.env) this.deps.rigRepo.setRigEnv(materializedRigId, rigSpec.env);
        if (rigSpec.permissionPolicy) {
          this.deps.rigRepo.setRigPermissionPolicy(materializedRigId, rigSpec.permissionPolicy);
          const rigAttachment = resolvePermissionPolicyAttachment(rigSpec.permissionPolicy, rigRoot, {
            readFile: (p) => this.deps.fsOps.readFile(p),
          });
          this.deps.rigRepo.setRigPolicyProvenance(materializedRigId, {
            origin: rigAttachment.origin,
            resolvedTarget: rigAttachment.resolvedTarget ?? null,
            declaringDir: rigAttachment.origin === "custom" ? rigRoot : null,
            launchPosture: rigAttachment.launchPosture,
          });
        }

        const currentRig = this.deps.rigRepo.getRig(materializedRigId)!;
        const logicalIdToNodeId = new Map(currentRig.nodes.map((node) => [node.logicalId, node.id]));
        const existingPodIds = new Set(
          currentRig.nodes
            .map((node) => node.logicalId.includes(".") ? node.logicalId.split(".")[0]! : null)
            .filter((value): value is string => value !== null),
        );

        for (const pod of rigSpec.pods) {
          if (existingPodIds.has(pod.id) && opts?.existingPodNamespace !== pod.id) {
            throw { code: "materialize_conflict", message: `Pod id '${pod.id}' already exists in rig '${currentRig.rig.name}'` };
          }
          for (const member of pod.members) {
            const qualifiedId = `${pod.id}.${member.id}`;
            if (logicalIdToNodeId.has(qualifiedId)) {
              throw { code: "materialize_conflict", message: `Logical ID '${qualifiedId}' already exists in rig '${currentRig.rig.name}'`,
                ...(opts?.recordCreated ? { existingNodeId: logicalIdToNodeId.get(qualifiedId) } : {}) };
            }
          }
        }

        const podIdMap: Record<string, string> = {};
        for (const pod of rigSpec.pods) {
          const existingPod = opts?.existingPodNamespace === pod.id
            ? this.deps.podRepo.getPodByNamespace(materializedRigId, pod.id)
            : null;
          if (opts?.existingPodNamespace === pod.id && !existingPod) {
            throw { code: "materialize_conflict", message: `Existing pod '${pod.id}' not found in rig '${currentRig.rig.name}'` };
          }
          const podRecord = existingPod ?? this.deps.podRepo.createPod(
            materializedRigId,
            pod.id,
            pod.label,
            {
              summary: pod.summary,
              continuityPolicyJson: pod.continuityPolicy ? JSON.stringify(pod.continuityPolicy) : undefined,
            },
          );
          podIdMap[pod.id] = podRecord.id;
          if (!existingPod) {
            persistedEvents.push(this.deps.eventBus.persistWithinTransaction({
              type: "pod.created",
              rigId: materializedRigId,
              podId: podRecord.id,
              namespace: podRecord.namespace,
              label: pod.label,
            }));
          }

          for (const member of pod.members) {
            const qualifiedId = `${pod.id}.${member.id}`;
            const { node, event } = this.createMemberNode({
              rigId: materializedRigId,
              qualifiedId,
              member,
              podId: podRecord.id,
              rigRoot,
              rigSpec,
              cwdOverride: opts?.cwdOverride,
            });
            opts?.recordCreated?.(materializedRigId, node.id);
            logicalIdToNodeId.set(qualifiedId, node.id);
            const assignedAccount = assignedAccounts.get(member);
            if (assignedAccount) this.recordStartedOnAccount(materializedRigId, node.id, deriveCanonicalSessionName(pod.id, member.id, currentRig.rig.name), assignedAccount);
            // Seam B R2: restart-stable provenance persists AT MATERIALIZE (a
            // materialized-but-never-launched seat must still restore its posture).
            // R2 HIGH-1: expansion into an EXISTING rig materializes through a SYNTHETIC
            // fragment with no rig-level ref — a ref-less member must inherit the
            // PERSISTED target-rig attachment (original declaring dir), never lose it.
            const materializeAttachment = this.resolveMemberPolicyAttachment(member.permissionPolicy, rigSpec.permissionPolicy, rigRoot);
            if (materializeAttachment) {
              this.persistNodePolicyProvenanceStrict(node.id, materializeAttachment);
            } else if (opts?.targetRigId) {
              const rigProv = this.deps.rigRepo.getRigPolicyProvenance(materializedRigId);
              if (rigProv) {
                this.deps.rigRepo.setNodePolicyProvenance(node.id, {
                  origin: rigProv.origin,
                  resolvedTarget: rigProv.resolvedTarget,
                  declaringDir: rigProv.declaringDir,
                  launchPosture: rigProv.launchPosture,
                });
              }
            }
            if (!opts?.targetRigId) {
              const defaultWarning = new NativePermissionStore(this.deps.db).recordNewTeamDefault(node.id);
              if (defaultWarning) preflightWarnings.push(defaultWarning);
            }
            nodeResults.push({ logicalId: qualifiedId, status: "materialized" });
            persistedEvents.push(event);
          }
        }

        for (const pod of rigSpec.pods) {
          for (const edge of pod.edges) {
            const fromId = logicalIdToNodeId.get(`${pod.id}.${edge.from}`);
            const toId = logicalIdToNodeId.get(`${pod.id}.${edge.to}`) ?? (edge.kind === "escalates_to" && isEscalationTargetRef(edge.to) ? edge.to : undefined);
            if (!fromId || !toId) {
              throw { code: "materialize_conflict", message: `Pod-local edge references missing node: ${pod.id}.${edge.from} -> ${pod.id}.${edge.to}` };
            }
            this.deps.rigRepo.addEdge(materializedRigId, fromId, toId, edge.kind);
          }
        }

        for (const edge of rigSpec.edges) {
          const fromId = logicalIdToNodeId.get(edge.from);
          const toId = logicalIdToNodeId.get(edge.to) ?? (edge.kind === "escalates_to" && isEscalationTargetRef(edge.to) ? edge.to : undefined);
          if (!fromId || !toId) {
            throw { code: "materialize_conflict", message: `Cross-pod edge references missing node: ${edge.from} -> ${edge.to}` };
          }
          this.deps.rigRepo.addEdge(materializedRigId, fromId, toId, edge.kind);
        }

        const layers = this.deps.rigRepo.getRigStartupLayers(materializedRigId) ?? { root: nodePath.resolve(rigRoot) };
        this.deps.rigRepo.setRigStartupLayers(materializedRigId, { ...layers, materializedSources: [
          ...(layers.materializedSources ?? []),
          { root: nodePath.resolve(rigRoot), spec: rigSpec,
            nodeIds: nodeResults.map(result => logicalIdToNodeId.get(result.logicalId)!),
            ...(opts?.cwdOverride ? { cwdOverride: opts.cwdOverride } : {}) },
        ] });

        persistedEvents.push(this.deps.eventBus.persistWithinTransaction({
          type: "topology.roster_recorded",
          rigId: materializedRigId,
          intendedNodeIds: [...logicalIdToNodeId.values()],
          source: "materialized_topology",
        }));

        if (!opts?.suppressSummaryEvent) {
          persistedEvents.push(this.deps.eventBus.persistWithinTransaction({
            type: "rig.imported",
            rigId: materializedRigId,
            specName: rigSpec.name,
            specVersion: rigSpec.version,
          }));
        }
      });

      tx();
      for (const event of persistedEvents) {
        this.deps.eventBus.notifySubscribers(event);
      }

      // OPR.0.5.3.6 — install the spec's shipped topology chain-file defaults
      // under topology.root (copy-if-absent: earned context is never
      // overwritten). Best-effort AFTER the persistence tx: a rig never fails
      // to materialize over a defaults copy, but failures are surfaced as
      // named warnings, never swallowed.
      if (this.deps.topologyRootResolver && !opts?.existingPodNamespace) {
        const defaults = installTopologyDefaults({
          specDir: rigRoot,
          rigName: rigSpec.name,
          podIds: rigSpec.pods.map((pod) => pod.id),
          topologyRoot: this.deps.topologyRootResolver(),
        });
        for (const f of defaults.failed) {
          preflightWarnings.push(`topology-defaults: could not install ${f.path}: ${f.error}`);
        }
      }

      return {
        ok: true,
        result: {
          rigId: materializedRigId,
          specName: rigSpec.name,
          specVersion: rigSpec.version,
          nodes: nodeResults,
          warnings: preflightWarnings,
        },
      };
    } catch (err) {
      if (err instanceof ProjectCwdError) {
        return { ok: false, code: "preflight_failed", errors: [err.message], warnings: preflightWarnings };
      }
      if (err && typeof err === "object" && "code" in err && "message" in err) {
        const typed = err as { code: string; message: string; existingNodeId?: string };
        if (typed.code === "materialize_conflict") {
          return { ok: false, code: "materialize_conflict", message: typed.message, ...(typed.existingNodeId ? { existingNodeId: typed.existingNodeId } : {}) };
        }
      }
      return { ok: false, code: "materialize_error", message: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Ordinary single-seat launch can start a never-occupied materialized member.
   * Reuse the original declaration and launch effect; history always stays on restore. */
  async launchFirstMaterializedNode(rigId: string, nodeId: string): Promise<{
    ok: boolean; rigId: string; nodeId: string; logicalId: string; code?: string;
    error?: string; sessionName?: string; warnings?: string[]; retryable?: boolean; processLimits?: LaunchLimits;
  } | null> {
    const guard = this.deps.tmuxAdapter?.deliveryGuard;
    if (guard && !guard.ownsLifecycle(nodeId)) {
      return guard.lifecycle([nodeId], () => this.launchFirstMaterializedNode(rigId, nodeId));
    }
    const rig = this.deps.rigRepo.getRig(rigId);
    const node = rig?.nodes.find(entry => entry.id === nodeId);
    const source = this.deps.rigRepo.getRigStartupLayers(rigId)?.materializedSources?.find(entry => entry.nodeIds.includes(nodeId));
    if (!rig || !node || !source) return null;
    const pristine = () => !this.deps.sessionRegistry.getBindingForNode(nodeId)
      && !this.deps.sessionRegistry.getSessionsForRig(rigId).some(session => session.nodeId === nodeId)
      && !this.db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ?").get(nodeId);
    if (!pristine()) return null;
    const failure = (code: string, error: string) => ({ ok: false, rigId, nodeId, logicalId: node.logicalId, code, error });
    const context = this.findMemberContext(source.spec, node.logicalId);
    if (!context) return failure("selection_changed", "The seat no longer matches its recorded member identity; inspect the rig before launching.");
    // The declaration supplies startup content; an ordinary launch uses saved seat settings.
    // Leave policy refs out of this synthetic spec so launchBinding uses saved provenance,
    // rather than treating an old declaration as a fresh request to reapply its permissions.
    const contract = () => {
      const liveRig = this.deps.rigRepo.getRig(rigId);
      const live = liveRig?.nodes.find(entry => entry.id === nodeId);
      if (!liveRig || !live) return null;
      return { name: liveRig.rig.name, logicalId: live.logicalId, podId: live.podId,
        member: { ...context.member, agentRef: live.agentRef ?? "", profile: live.profile ?? "default", runtime: live.runtime ?? "",
          model: live.model ?? undefined, effort: live.effort ?? undefined, advisor: live.advisor ?? undefined,
          claudeMcp: live.runtime === "claude-code" ? live.claudeMcp ?? undefined : undefined,
          claudeRemoteControl: live.runtime === "claude-code" ? live.claudeRemoteControl ?? undefined : undefined,
          launchWrapper: isLaunchWrapperRuntime(live.runtime) ? (live.launchWrapper ?? []) : undefined,
          // #3253: a stored value that can't be read is left as stored (undefined keeps it), never cleared ({}): the
          // launch then says it's invalid instead of starting the seat without it.
          processLimits: live.processLimitsError ? undefined : live.processLimits ? { ...live.processLimits } : {},
          codexConfigProfile: live.codexConfigProfile ?? undefined, cwd: live.cwd ?? context.member.cwd,
          env: live.env ?? undefined, restorePolicy: live.restorePolicy ?? undefined, sessionSource: live.sessionSource ?? undefined,
          // #3395: the first start keeps the stored pool block, as an ordinary launch does.
          pool: undefined, unusablePool: undefined,
          keepAlive: live.keepAlive === true, permissionPolicy: undefined },
        effortChoice: live.effortChoice ?? null, env: this.deps.rigRepo.getRigEnv(rigId),
        policyRef: live.permissionPolicy ?? null, rigPolicyRef: this.deps.rigRepo.getRigPermissionPolicy(rigId),
        policy: this.deps.rigRepo.getNodePolicyProvenance(nodeId), rigPolicy: this.deps.rigRepo.getRigPolicyProvenance(rigId) };
    };
    const saved = contract()!;
    // The launch applies the seat's current saved Codex envelope (NativePermissionStore, at startup), not the declared
    // one, so the preflight's rig reach advisory reads that one too. A cleared envelope means none; one that can't be
    // read refuses the launch on its own.
    let codexPermissions: RigSpecPodMember["codexPermissions"];
    if (saved.member.runtime === "codex") {
      try { codexPermissions = new NativePermissionStore(this.db).launchOverride(nodeId, "codex").codexPermissions; }
      catch { /* see above */ }
    }
    const member = saved.member.runtime === "codex" ? { ...saved.member, codexPermissions } : saved.member;
    const selected = { ...source.spec, name: saved.name, env: saved.env ?? undefined, permissionPolicy: undefined,
      pods: [{ ...context.pod, members: [member], edges: [] }], edges: [] };
    const inherited = saved.policy ? { ...saved.policy, ref: saved.policy.nodeRef ?? saved.rigPolicy?.rigRef ?? "none",
      resolvedTarget: saved.policy.resolvedTarget ?? undefined, declaringDir: saved.policy.declaringDir ?? undefined }
      : this.inheritedPermissionPolicy(rigId);
    const preflight = await preflightValidatedSpec(selected, { rigRoot: source.root, rigNameOverride: saved.name,
      fsOps: this.deps.fsOps, skillsRoot: this.resolveSkillsRoot(), ...this.systemWorldResolutionContext(),
      inheritedPermissionPolicy: inherited, exec: this.deps.exec, claudeActivityAssets: this.deps.claudeActivityAssets });
    if (!preflight.ready) return failure("preflight_failed", preflight.errors.join("; "));
    const name = deriveCanonicalSessionName(context.pod.id, saved.member.id, saved.name);
    try { await this.deps.tmuxAdapter?.startServer(); }
    catch { return failure("target_liveness_unknown", "The tmux server could not be started; nothing was launched. Check rig doctor and the daemon’s tmux server, then retry."); }
    const probe = await this.deps.tmuxAdapter?.probeSession(name);
    if (probe?.state === "present") return failure("target_session_present", `Session "${name}" is present; nothing was launched. Inspect it with rig capture ${name} before choosing whether to stop it.`);
    if (probe?.state !== "absent") return failure("target_liveness_unknown", `Could not determine whether session "${name}" exists; nothing was launched. Check rig doctor and the daemon's tmux server, then retry.`);
    if (!pristine() || !isDeepStrictEqual(contract(), saved)) {
      return failure("selection_changed", "The seat identity, occupancy or launch settings changed during first-start checks; inspect its status and retry.");
    }
    const changed = (["agentRef", "profile", "runtime", "model", "effort", "advisor", "codexConfigProfile"] as const)
      .filter(key => !isDeepStrictEqual(saved.member[key] ?? null, context.member[key] ?? null));
    const changes: string[] = [...changed];
    if (!sameLaunchWrapper(saved.member.launchWrapper, context.member.launchWrapper)) changes.push("launchWrapper");
    if (!sameProcessLimits(saved.member.processLimits, context.member.processLimits)) changes.push("processLimits");
    if (saved.effortChoice && saved.effortChoice !== (context.member.effort ?? null)) changes.push("saved effort choice");
    if (saved.policyRef !== (context.member.permissionPolicy ?? null)
      || saved.rigPolicyRef !== (source.spec.permissionPolicy ?? null)) changes.push("permission policy");
    // #2940: the synthetic spec carries the seat's resolved keep_alive, not a declaration of the member's.
    const launched = await this.launchValidatedSpec(selected, source.root, rigId, undefined, { authoredKeepAlive: false });
    if (!launched.ok) return failure(launched.code, "message" in launched ? launched.message : launched.errors.join("; "));
    const result = launched.result.nodes[0]!;
    if (changes.length) preflight.warnings.push(`First start uses the seat's current saved ${changes.join(", ")} instead of the materialized declaration.`);
    // #3395: the first start launches from the seat's stored settings, so a stored pool block that can't be used is
    // reported from the node (the synthetic member above leaves the pool out).
    preflight.warnings.push(...storedPoolAdvisories(node.logicalId, this.deps.rigRepo.getNodePool(nodeId)));
    return { ok: result.status === "launched", rigId, nodeId, logicalId: node.logicalId,
      // #3253: a refusal for the seat's limit keeps its own code (the route maps it), not the generic status
      ...(result.status !== "launched" ? { code: result.code ?? result.status, error: result.error } : {}),
      ...(result.retryable !== undefined ? { retryable: result.retryable } : {}),
      ...(result.processLimits ? { processLimits: result.processLimits } : {}),
      sessionName: result.sessionName, warnings: [...preflight.warnings, ...(launched.result.warnings ?? [])] };
  }

  async launchMaterialized(
    rigSpecYaml: string,
    rigRoot: string,
    targetRigId: string,
  ): Promise<LaunchMaterializedOutcome> {
    let raw: unknown;
    try {
      raw = PodRigSpecCodec.parse(rigSpecYaml);
    } catch (err) {
      return { ok: false, code: "validation_failed", errors: [(err as Error).message] };
    }

    const targetRig = this.deps.rigRepo.getRig(targetRigId);
    if (!targetRig) {
      return { ok: false, code: "target_rig_not_found", message: `Rig "${targetRigId}" not found` };
    }

    const validation = PodRigSpecSchema.validate(raw, {
      externalQualifiedIds: targetRig.nodes.map((node) => node.logicalId),
    });
    if (!validation.valid) {
      return { ok: false, code: "validation_failed", errors: validation.errors };
    }

    const rigSpec = PodRigSpecSchema.normalize(raw as Record<string, unknown>);
    const launched = await this.launchValidatedSpec(rigSpec, rigRoot, targetRigId);
    // #3395: the pool advisories join this launch path's warnings once (the shared launch core does not add them), and
    // the re-apply arms the seat-pool job of each member it applied
    const pool = poolAdvisories(raw);
    if (!launched.ok) return launched;
    const logicalIds = new Set(rigSpec.pods.flatMap((pod) => pod.members.map((member) => `${pod.id}.${member.id}`)));
    const armed = this.armSeatPools(targetRigId, logicalIds);
    if (pool.length === 0 && armed.length === 0) return launched;
    return { ...launched, result: { ...launched.result, warnings: [...(launched.result.warnings ?? []), ...pool, ...armed] } };
  }

  /** #3395: the seat-pool arm for the rig's nodes (or the named ones), one node at a time, each in its own try/catch so
   *  one node never stops the others or fails the launch; returns the launch warnings. A failed read of the rig's nodes
   *  is one warning, and no node is armed: it never fails the launch either. */
  private armSeatPools(rigId: string, logicalIds?: ReadonlySet<string>): string[] {
    const arm = this.deps.seatPoolArm;
    if (!arm) return [];
    let nodes: ReadonlyArray<{ id: string; logicalId: string }>;
    try {
      nodes = this.deps.rigRepo.getRig(rigId)?.nodes ?? [];
    } catch (error) {
      return [`rig ${rigId}: seat-pool jobs not ensured: ${error instanceof Error ? error.message : String(error)}`];
    }
    const warnings: string[] = [];
    for (const node of nodes) {
      if (logicalIds && !logicalIds.has(node.logicalId)) continue;
      try {
        const warning = arm(node.id);
        if (warning) warnings.push(warning);
      } catch (error) {
        warnings.push(`${node.logicalId}: seat-pool job not ensured: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return warnings;
  }

  /**
   * launch CORE (OPR.0.3.3.24): given an already-parsed+validated spec whose
   * nodes are already materialized, compute launch order and bring each node
   * live via the launch-binding primitive. Extracted from launchMaterialized so
   * `expand` (and the add_member op) launch a structured spec WITHOUT a YAML
   * round-trip; launchMaterialized(yaml) is the parse/validate/normalize front
   * over it. Behaviour identical (loop body relocated verbatim).
   */
  async launchValidatedSpec(
    rigSpec: PodRigSpec,
    rigRoot: string,
    targetRigId: string,
    cwdOverride?: string,
    launchOpts?: { keepRecordedAdditions?: boolean; authoredKeepAlive?: boolean; onSessionRegistered?: (sessionId: string) => void },
  ): Promise<LaunchMaterializedOutcome> {
    const launchOrder = computePodLaunchOrder(rigSpec);
    const podWarnings: string[] = [];
    const nodeResults: LaunchMaterializedNodeResult[] = [];

    for (const logicalId of launchOrder) {
      const memberContext = this.findMemberContext(rigSpec, logicalId);
      if (!memberContext) {
        nodeResults.push({
          logicalId,
          nodeId: "",
          status: "failed",
          error: `Unable to resolve member definition for "${logicalId}"`,
        });
        continue;
      }

      const node = this.deps.rigRepo.getRig(targetRigId)?.nodes.find((entry) => entry.logicalId === logicalId);
      if (!node) {
        nodeResults.push({
          logicalId,
          nodeId: "",
          status: "failed",
          error: `Node "${logicalId}" not found after materialization`,
        });
        continue;
      }

      // #2940: an authored spec applied now is the member's current keep_alive declaration, as its launch rewrites the
      // resolved value; the recipe an export reads keeps it. A synthetic spec built from the seat's saved settings
      // (`authoredKeepAlive: false`) declares nothing.
      if (launchOpts?.authoredKeepAlive !== false) {
        try { this.deps.rigRepo.setNodeAuthoredKeepAlive(node.id, logicalId, memberContext.member.keepAlive); } catch { /* best-effort */ }
      }
      const launched = await this.launchValidatedMember({
        createCwd: true,
        rigId: targetRigId,
        rigSpec,
        rigRoot,
        pod: memberContext.pod,
        member: memberContext.member,
        qualifiedId: logicalId,
        nodeId: node.id,
        cwdOverride,
        ...(launchOpts?.keepRecordedAdditions ? { keepRecordedAdditions: true } : {}),
        ...(launchOpts?.onSessionRegistered ? { onSessionRegistered: launchOpts.onSessionRegistered } : {}),
      });

      if (launched.warnings?.length) {
        podWarnings.push(...launched.warnings);
      }

      nodeResults.push({
        logicalId,
        nodeId: node.id,
        status: launched.status,
        error: launched.error,
        sessionName: launched.sessionName,
        ...("code" in launched && launched.code ? { code: launched.code } : {}),
        ...("retryable" in launched && launched.retryable !== undefined ? { retryable: launched.retryable } : {}),
        ...(launched.processLimits ? { processLimits: launched.processLimits } : {}),
      });
    }

    return {
      ok: true,
      result: {
        nodes: nodeResults,
        warnings: podWarnings.length > 0 ? podWarnings : undefined,
      },
    };
  }

  /**
   * add_member converge op (OPR.0.3.3.24): add a single MEMBER to an EXISTING
   * pod in a live rig. S9 makes this the ordinary-growth front over the same
   * materializeValidatedSpec + launchValidatedSpec effect ingress used by pod
   * expansion; this method owns validation and result shaping, not a sibling
   * create/launch transaction.
   *
   * Identity-migration-FREE: the new node mints a fresh node id + fresh logical
   * id + fresh `@rigged_*` at launch; no existing seat's logical id,
   * continuity_state, queue routing, or session is re-keyed. This is the
   * source-visible fault line that lets add_member ship while move/fork wait for
   * the 0.4.0 identity stack.
   *
   * It resolves the EXISTING pod's DB id via `podRepo.getPodByNamespace`, then
   * explicitly tells the shared materializer to reuse that pod. The pod-exists
   * guard is lifted only for this named target; the per-member duplicate-logical-
   * id guard is KEPT (AC-3).
   */
  async addMemberToPod(
    rigId: string,
    podNamespace: string,
    memberFragment: Record<string, unknown>,
    rigRoot: string,
    opts?: { cwdOverride?: string; edges?: Array<{ from: string; to: string; kind: string }>;
      /** A fork's source seat: its launch additions are copied into this new seat once it is validated, and kept. */
      launchAdditionsFrom?: SeatSkillPaths; recordCreated?: RecordCreated;
      /** Told the new session's id as soon as its row is committed (NodeLauncher's onSessionRegistered). */
      onSessionRegistered?: (sessionId: string) => void },
  ): Promise<AddMemberOutcome> {
    // 1. Resolve the rig.
    const rig = this.deps.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", message: `Rig "${rigId}" not found.` };
    }

    // 2. Resolve the EXISTING pod's DB id via getPodByNamespace (the corrected
    // pod-id source — NOT a pre-computed namespace->podId map). Honest not-found
    // with the available namespaces so the caller can correct the handle.
    const pod = this.deps.podRepo.getPodByNamespace(rigId, podNamespace);
    if (!pod) {
      const available = this.deps.podRepo.getPodsForRig(rigId).map((p) => p.namespace);
      const hint = available.length > 0 ? available.join(", ") : "(none)";
      return {
        ok: false,
        code: "pod_not_found",
        message: `Pod "${podNamespace}" not found in rig "${rig.rig.name}". Existing pods: ${hint}. Check the namespace, or add a new pod with \`rig expand\`.`,
      };
    }

    // 3. Build a minimal one-pod-one-member raw spec around the EXISTING pod so
    // the new member runs the SAME validate + preflight the materialize front
    // does — without a whole-rig spec or a YAML round-trip. The member fragment
    // is embedded raw (spec snake_case shape, as expand's structured path emits);
    // validate/normalize is the type gate. The pod's cold_start is its members' default and only launch recipes hold it:
    // a seat created from the rig's spec stores the whole spec, so a pod with no members yet is declared in another
    // pod's seats. The new seat's recipe takes the one value the rig's recipes state for this pod (none: left unset).
    const podColdStarts = new Set(rig.nodes
      .map((node) => this.deps.rigRepo.getNodeLaunchRecipe(node.id)?.rigSpec.pods.find((saved) => saved.id === podNamespace)?.coldStart)
      .filter((coldStart) => coldStart !== undefined));
    // The pod's on_demand is its members' default the same way: one stated value is carried, and a member's own flag wins.
    const podOnDemands = new Set(rig.nodes
      .map((node) => this.deps.rigRepo.getNodeLaunchRecipe(node.id)?.rigSpec.pods.find((saved) => saved.id === podNamespace)?.onDemand)
      .filter((onDemand) => onDemand !== undefined));
    const rawSpec: Record<string, unknown> = {
      version: "0.2",
      name: rig.rig.name,
      pods: [{ id: podNamespace, label: pod.label, ...(podColdStarts.size === 1 ? { cold_start: [...podColdStarts][0] } : {}),
        ...(podOnDemands.size === 1 ? { on_demand: [...podOnDemands][0] } : {}),
        members: [memberFragment], edges: [] }],
      edges: [],
    };

    // 4. Validate + normalize. externalQualifiedIds is the existing rig's node
    // set (matches the materialize front; used for cross-pod edge resolution).
    const validation = PodRigSpecSchema.validate(rawSpec, {
      externalQualifiedIds: rig.nodes.map((node) => node.logicalId),
    });
    if (!validation.valid) {
      return { ok: false, code: "validation_failed", errors: validation.errors };
    }
    const rigSpec = PodRigSpecSchema.normalize(rawSpec);
    const member = rigSpec.pods[0]!.members[0]!;
    const qualifiedId = `${podNamespace}.${member.id}`;

    // 5. KEEP the per-member duplicate-logical-id guard (AC-3). The pod-exists
    // guard is lifted (we are adding to a live pod on purpose), but minting a
    // colliding logical id would be a real seat collision — reject it honestly.
    // (validate's externalQualifiedIds only resolves edge targets; it does NOT
    // reject a member colliding with an existing node, so this guard is load-bearing.)
    const existingNode = rig.nodes.find((node) => node.logicalId === qualifiedId);
    if (existingNode) {
      return {
        ok: false,
        code: "member_conflict",
        ...(opts?.recordCreated ? { existingNodeId: existingNode.id } : {}),
        message: `Member "${qualifiedId}" already exists in rig "${rig.rig.name}". Pick a different member id, or remove the existing seat first.`,
      };
    }

    // 6. Preflight the new member on the normalized spec (same checks the
    // materialize front runs, via the core, using this adapter's fsOps).
    // rigNameOverride suppresses the rig-name-collision check (we are appending
    // to an existing rig, exactly like expand's structured path).
    const preflight = await preflightValidatedSpec(rigSpec, {
      rigRoot,
      cwdOverride: opts?.cwdOverride,
      fsOps: this.deps.fsOps,
      skillsRoot: this.resolveSkillsRoot(),
      ...this.systemWorldResolutionContext(),
      rigNameOverride: rig.rig.name,
      inheritedPermissionPolicy: this.inheritedPermissionPolicy(rigId),
      exec: this.deps.exec,
    });
    // #3395: the pool advisories join this launch path's warnings once, here; the launch half below does not add them
    preflight.warnings.push(...poolAdvisories(rawSpec));
    if (!preflight.ready) {
      return { ok: false, code: "preflight_failed", errors: preflight.errors, warnings: preflight.warnings };
    }

    // 6b. Stop before a seat exists if a required file the rig or this pod declared is gone, for a runtime that reads startup files.
    const missingInherited = this.runtimeTakesStartupFiles(member.runtime)
      ? this.inheritedStartupFileErrors(rigId, rig.rig.name, podNamespace)
      : [];
    if (missingInherited.length > 0) {
      return { ok: false, code: "preflight_failed", errors: missingInherited, warnings: preflight.warnings };
    }

    // 7. Validate + resolve any declared pod-local edges BEFORE creating the
    // node, so a bad edge fails fast with no orphan seat. Two honest failure
    // classes: (a) DECLARATION validity (non-array / empty fields / a kind
    // outside the canonical VALID_EDGE_KINDS - mirrors the rigspec pod-local
    // edge contract, NOT a second looser path) -> validation_failed; (b) live
    // ENDPOINT resolution against the new member + existing pod-mates ->
    // edge_unresolved. Edges carry NO runtime behavior yet (the edge-runtime
    // fence); we persist the declared graph so it is NOT silently dropped (FM2).
    const rawEdges = opts?.edges;
    if (rawEdges !== undefined && rawEdges !== null && !Array.isArray(rawEdges)) {
      return { ok: false, code: "validation_failed", errors: ["edges: must be an array of { from, to, kind }"] };
    }
    const declaredEdges = Array.isArray(rawEdges) ? rawEdges : [];
    const edgeErrors: string[] = [];
    declaredEdges.forEach((edge, i) => {
      if (typeof edge?.from !== "string" || typeof edge?.to !== "string" || typeof edge?.kind !== "string"
        || edge.from.trim() === "" || edge.to.trim() === "" || edge.kind.trim() === "") {
        edgeErrors.push(`edges[${i}]: from, to, and kind are required non-empty strings`);
        return;
      }
      if (!VALID_EDGE_KINDS.has(edge.kind)) {
        edgeErrors.push(`edges[${i}].kind: must be one of ${[...VALID_EDGE_KINDS].join(", ")} (got "${edge.kind}")`);
      }
    });
    if (edgeErrors.length > 0) {
      return { ok: false, code: "validation_failed", errors: edgeErrors };
    }
    const knownLogicalIds = new Set<string>([...rig.nodes.map((node) => node.logicalId), qualifiedId]);
    const resolvedEdges: Array<{ from: string; to: string; kind: string }> = [];
    for (const edge of declaredEdges) {
      const from = `${podNamespace}.${edge.from}`;
      const to = edge.kind === "escalates_to" && isEscalationTargetRef(edge.to) ? edge.to : `${podNamespace}.${edge.to}`;
      if (!knownLogicalIds.has(from) || (!knownLogicalIds.has(to) && !(edge.kind === "escalates_to" && isEscalationTargetRef(to)))) {
        const missing = !knownLogicalIds.has(from) ? from : to;
        return { ok: false, code: "edge_unresolved", message: `Pod-local edge references "${missing}", which is neither the new member "${qualifiedId}" nor an existing seat in rig "${rig.rig.name}". Use member ids within pod "${podNamespace}".` };
      }
      resolvedEdges.push({ from, to, kind: edge.kind });
    }

    // 8. Feed the already-validated member and edges to the ONE creation
    // effect. Pod-local edges may name existing pod-mates, so they are checked
    // above against the live topology, then attached after schema validation.
    rigSpec.pods[0]!.edges = declaredEdges;
    const materialized = await this.materializeValidatedSpec(rigSpec, rigRoot, preflight.warnings, {
      targetRigId: rigId,
      suppressSummaryEvent: true,
      cwdOverride: opts?.cwdOverride,
      existingPodNamespace: podNamespace,
      recordCreated: opts?.recordCreated,
    });
    if (!materialized.ok) {
      const message = "message" in materialized
        ? materialized.message
        : "errors" in materialized
          ? materialized.errors.join("; ")
          : "member materialization failed";
      if (materialized.code === "materialize_conflict") {
        return { ok: false, code: "member_conflict", message, ...(opts?.recordCreated && materialized.existingNodeId ? { existingNodeId: materialized.existingNodeId } : {}) };
      }
      return { ok: false, code: "materialize_error", message };
    }

    // A fork's launch additions go only into the seat just validated and created above (OPR.0.7.0.9).
    const launchAdditions = opts?.launchAdditionsFrom && member.runtime === "claude-code"
      ? carrySeatLaunchAdditions(opts.launchAdditionsFrom, seatSkillPaths({ rigId, logicalId: qualifiedId, storageKey: this.deps.rigRepo.getRig(rigId)?.nodes.find(n => n.logicalId === qualifiedId)?.seatStorageKey, runtime: member.runtime }))
      : undefined;

    // 9. The shared launch effect owns startup projection + delivery +
    // readiness + `@rigged_*` for both expansion and ordinary growth.
    const launchOutcome = await this.launchValidatedSpec(rigSpec, rigRoot, rigId, opts?.cwdOverride,
      launchAdditions?.kept || opts?.onSessionRegistered
        ? { ...(launchAdditions?.kept ? { keepRecordedAdditions: true } : {}), ...(opts?.onSessionRegistered ? { onSessionRegistered: opts.onSessionRegistered } : {}) }
        : undefined);
    if (!launchOutcome.ok) {
      const message = "message" in launchOutcome
        ? launchOutcome.message
        : "errors" in launchOutcome
          ? launchOutcome.errors.join("; ")
          : "member launch failed";
      return { ok: false, code: "materialize_error", message };
    }
    const launched = launchOutcome.result.nodes.find((node) => node.logicalId === qualifiedId);
    if (!launched) {
      return { ok: false, code: "materialize_error", message: `No launch outcome returned for member "${qualifiedId}".` };
    }

    return {
      ok: true,
      result: {
        podId: pod.id,
        podNamespace,
        node: {
          logicalId: qualifiedId,
          nodeId: launched.nodeId,
          status: launched.status,
          error: launched.error,
          sessionName: launched.sessionName,
        },
        edges: resolvedEdges,
        warnings: [...(materialized.result.warnings ?? []), ...(launchOutcome.result.warnings ?? [])],
        ...(launchAdditions ? { launchAdditions } : {}),
      },
    };
  }

  /** Recover the legacy gap where projection failed before startup context was
   * persisted. This is an explicit first-start retry, never a resume/fresh fallback.
   * The operator supplies the original member source after exiting and cleaning
   * the failed shell. Existing validation, projection and startup delivery own all
   * effects; no node, history, token or startup-context row is fabricated here. */
  async retryFirstStart(rigId: string, nodeId: string, memberFragment: Record<string, unknown>, rigRoot: string): Promise<
    { ok: false; code: string; message: string; retryable?: boolean; processLimits?: LaunchLimits } |
    { ok: true; rigId: string; nodeId: string; logicalId: string; status: "launched"; sessionName?: string; warnings?: string[] }
  > {
    const guard = this.deps.tmuxAdapter?.deliveryGuard;
    if (guard && !guard.ownsLifecycle(nodeId)) {
      return guard.lifecycle([nodeId], () => this.retryFirstStart(rigId, nodeId, memberFragment, rigRoot));
    }
    const refuse = (message: string) => ({ ok: false as const, code: "first_start_retry_refused", message });
    const rig = this.deps.rigRepo.getRig(rigId);
    const node = rig?.nodes.find(n => n.id === nodeId);
    const podRow = node && this.deps.podRepo.getPodsForRig(rigId).find(p => p.id === node.podId);
    if (!rig || !node || !podRow || node.runtime === "terminal") return refuse("Retry requires an existing agent member in a pod.");
    if (!nodePath.isAbsolute(rigRoot)) return refuse("Supply the original absolute --rig-root for agent resolution.");

    const eligible = (): string | undefined => {
      const current = this.deps.rigRepo.getRig(rigId)?.nodes.find(n => n.id === nodeId);
      if (!current || JSON.stringify(current) !== JSON.stringify(node)) return "Seat changed during recovery checks; inspect it before retrying.";
      if (this.deps.sessionRegistry.getBindingForNode(nodeId)) return "Seat is still bound. Exit the failed shell, then use rig seat clean; retry never stops a process.";
      if (this.db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ?").get(nodeId)) return "Startup context already exists; use the ordinary seat lifecycle commands.";
      const sessions = this.deps.sessionRegistry.getSessionsForRig(rigId).filter(s => s.nodeId === nodeId);
      if (sessions.length === 0 || sessions.some(s => s.status !== "exited" || s.startupStatus !== "failed" || s.origin !== "launched" || s.resumeToken)) {
        return "Every prior session must be an exited, failed first start with no native resume token.";
      }
      if (this.db.prepare("SELECT 1 FROM occupant_tenures WHERE node_id = ? AND native_session_id_at_boot IS NOT NULL").get(nodeId)
        || this.db.prepare("SELECT 1 FROM applied_launch_observations a JOIN occupant_tenures t USING (generation_uuid) WHERE t.node_id = ?").get(nodeId)) {
        return "A native identity or applied launch was recorded; first-start retry cannot replace it.";
      }
      const events = this.db.prepare("SELECT type, payload FROM events WHERE node_id = ? AND type IN ('node.startup_ready', 'node.startup_failed') ORDER BY seq").all(nodeId) as Array<{ type: string; payload: string }>;
      if (events.some(e => e.type === "node.startup_ready")) return "This seat previously reached startup readiness.";
      // Old producers have no structured phase field. Admit only their exact
      // projection-failure prefixes, which precede launchHarness in startNode.
      try {
        const failures = events.map(e => JSON.parse(e.payload) as { sessionId?: string; error?: string });
        if (sessions.some(s => {
          const last = failures.filter(f => f.sessionId === s.id).at(-1);
          return !last || typeof last.error !== "string" || !/^Projection (failed for |error: )/.test(last.error);
        })) return "Retained events do not prove projection failed before native launch for every session.";
      } catch { return "Retained startup failure evidence is unreadable."; }
    };
    const initialRefusal = eligible();
    if (initialRefusal) return refuse(initialRefusal);

    const retainedFields = new Set(["id", "label", "agent_ref", "profile", "runtime", "model", "effort", "advisor", "cwd", "role", "codex_config_profile", "permission_policy", "claude_permissions", "claude_auto_mode", "claude_deny_instead_of_prompting", "claude_denied_mcp_servers", "claude_token", "claude_mcp", "codex_permissions", "launch_wrapper", "process_limits", "statusline_throttle", "claude_remote_control", "restore_policy", "cold_start", "keep_alive"]);
    if (Object.keys(memberFragment).some(key => !retainedFields.has(key))) return refuse("Retry accepts only retained member fields; topology and startup overrides require a separate change.");
    const rawSpec = { version: "0.2", name: rig.rig.name, pods: [{ id: podRow.namespace, label: podRow.label, members: [memberFragment], edges: [] }], edges: [] };
    const validation = PodRigSpecSchema.validate(rawSpec);
    if (!validation.valid) return refuse(validation.errors.join("; "));
    const rigSpec = PodRigSpecSchema.normalize(rawSpec);
    const pod = rigSpec.pods[0]!;
    const member = pod.members[0]!;
    // These overrides were not retained on the old node. Refuse to guess them or
    // introduce new startup/session-source behavior in a recovery request.
    if (member.startup || member.starterRef || member.sessionSource || member.compactionStrategy || member.mechanic || node.sessionSource) {
      return refuse("First-start retry does not accept unretained member startup, continuity or session-source overrides.");
    }
    const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
    // #3253: a stored limit that can't be read is not compared, and the retry never writes over it (not even with `{}`):
    // it stays as stored, and the launch reports it `process_limits_invalid`.
    const limitsReadable = !node.processLimitsError;
    if (`${pod.id}.${member.id}` !== node.logicalId || !same(member.agentRef, node.agentRef) || !same(member.profile, node.profile)
      || !same(member.runtime, node.runtime) || !same(member.role, node.role) || !same(member.label, node.label) || !same(member.codexConfigProfile, node.codexConfigProfile)
      || !same(member.permissionPolicy, node.permissionPolicy) || !same(member.claudeMcp, node.claudeMcp)
      || !same(member.claudeRemoteControl, node.claudeRemoteControl) || !sameLaunchWrapper(member.launchWrapper, node.launchWrapper)
      || (limitsReadable && !sameProcessLimits(member.processLimits, node.processLimits))) return refuse("Member source disagrees with the retained seat identity or policy.");
    const resolved = resolveAgentRef(member.agentRef, rigRoot, this.deps.fsOps);
    if (!resolved.ok) return refuse(resolved.code === "validation_failed" ? resolved.errors.join("; ") : resolved.error);
    if (!node.resolvedSpecHash || resolved.resolved.hash !== node.resolvedSpecHash) return refuse("Agent source hash differs from the failed first start.");
    const config = await resolveNodeConfigAsync({ baseSpec: resolved.resolved, importedSpecs: resolved.imports, collisions: resolved.collisions,
      profileName: member.profile, specRoot: rigRoot, member, pod, rig: this.withRigStartupLayers(rigSpec, this.rigStartupLayers(rigSpec, rigRoot, rigId)),
      skillsRoot: this.resolveSkillsRoot(), ...this.systemWorldResolutionContext() }).catch(failedLaunchResolution);
    if (!config.ok) return refuse(config.errors.join("; "));
    // A seat whose first start failed before Advisor support recorded no Advisor, though its unchanged agent spec (the
    // hash above) may name one. Its retry keeps the launch it recorded: no Advisor, stored and launched alike. Any
    // other Advisor difference changes the launch and is refused below. #2940: the retry carries the seat's saved
    // keep_alive, whatever the member now resolves: it is a recovery of the seat as it was, not a change to it.
    const advisorKept = node.advisor == null && member.advisor === undefined && config.config.advisor != null
      ? { ...config, config: { ...config.config, advisor: undefined } } : config;
    const launchConfig = { ...advisorKept, config: { ...advisorKept.config, keepAlive: node.keepAlive === true } };
    if (!same(launchConfig.config.model, node.model) || !same(launchConfig.config.effort, node.effort) || !same(launchConfig.config.advisor, node.advisor) || !same(launchConfig.config.cwd, node.cwd) || !same(launchConfig.config.restorePolicy, node.restorePolicy)) {
      return refuse("Resolved model, effort, advisor, cwd or restore policy differs from the failed first start.");
    }
    const preflight = await preflightValidatedSpec(rigSpec, { rigRoot, fsOps: this.deps.fsOps, skillsRoot: this.resolveSkillsRoot(),
      ...this.systemWorldResolutionContext(), rigNameOverride: rig.rig.name, inheritedPermissionPolicy: this.inheritedPermissionPolicy(rigId), exec: this.deps.exec });
    if (!preflight.ready) return refuse(preflight.errors.join("; "));
    const names = new Set([deriveCanonicalSessionName(pod.id, member.id, rig.rig.name),
      ...this.deps.sessionRegistry.getSessionsForRig(rigId).filter(s => s.nodeId === nodeId).map(s => s.sessionName)]);
    try {
      for (const name of names) {
        if ((await this.deps.tmuxAdapter?.probeSession(name))?.state !== "absent") return refuse(`Session "${name}" is live or its liveness is unknown; no retry was attempted.`);
      }
    } catch { return refuse("Session liveness could not be determined; no retry was attempted."); }
    const finalRefusal = eligible();
    if (finalRefusal) return refuse(finalRefusal);
    const launchMember = limitsReadable ? member : { ...member, processLimits: undefined };
    const result = await this.launchExistingAgentMember({ rigId, nodeId, qualifiedId: node.logicalId, rigSpec, rigRoot, pod, member: launchMember,
      resolveResult: resolved, configResult: launchConfig, keepRecordedAdditions: true, createCwd: true });
    // The launch takes the saved deny list, not the member's, so a difference is said, from what the launch was given: the
    // saved list can change at any point here. An unreadable one has the launch's own warning.
    const launched = result.claudeDeniedMcpServersLaunched;
    const deniedNotice = launched === undefined || (launched !== null && !Array.isArray(launched))
      || JSON.stringify(member.claudeDeniedMcpServers) === JSON.stringify(launched ?? undefined) ? undefined
      : launched ? `The retry kept this seat's saved claude_denied_mcp_servers, which differs from the member's. To change it on purpose, run \`rig seat set-permissions ${result.sessionName} --denied-mcp-servers <names...> --reason "<why>"\` or \`rig seat set-permissions ${result.sessionName} --clear-denied-mcp-servers --reason "<why>"\`.`
        : `This seat has no saved claude_denied_mcp_servers, so the retry launched without the member's list and did not save it. To set it on purpose, run \`rig seat set-permissions ${result.sessionName} --denied-mcp-servers <names...> --reason "<why>"\`.`;
    if (result.status !== "launched") {
      // The CLI prints only the message of a refusal, so a harness that did launch is reported there.
      const message = result.error ?? "First-start retry did not reach readiness.";
      // An unreadable list is a launch warning, which a refusal doesn't carry, so the message says it.
      const said = deniedNotice ?? (!launched || Array.isArray(launched) ? undefined
        : "notApplied" in launched ? launched.notApplied : launched.unreadable);
      return { ok: false, code: result.code ?? result.status, message: said ? `${message} ${said}` : message,
        ...(result.retryable !== undefined ? { retryable: result.retryable } : {}),
        ...(result.processLimits ? { processLimits: result.processLimits } : {}) };
    }
    // The preflight above covers the whole rig and isn't returned; this member's agent spec advisories are.
    // #3395: the retry launches from the seat's stored settings (the fragment can't carry `pool`), so a stored pool
    // block that can't be used is reported from the node, as the first start does.
    const warnings = [...agentSpecAdvisoryWarnings(node.logicalId, resolved),
      ...storedPoolAdvisories(node.logicalId, this.deps.rigRepo.getNodePool(nodeId)), ...(result.warnings ?? []),
      ...(deniedNotice ? [deniedNotice] : [])];
    return { ok: true, rigId, nodeId, logicalId: node.logicalId, status: "launched", sessionName: result.sessionName, warnings: warnings.length ? warnings : result.warnings };
  }

  async instantiate(rigSpecYaml: string, rigRoot: string, opts?: { nonInterruptive?: boolean; cwdOverride?: string; plannedProjectRoots?: import("./cwd-resolution.js").PlannedProjectRoots; env?: SeatEnv; installRoot?: string; force?: boolean; recordCreated?: RecordCreated; prelaunchHook?: (rigId: string, replacedRigIds: readonly string[]) => Promise<{ ok: true; rollback?: () => Promise<void> } | { ok: false; code: string; message: string; retainRig?: boolean }> }): Promise<InstantiateOutcome> {
    // #141: while an import may archive a stopped same-name generation, allow one import per rig name at
    // a time on this daemon. Otherwise two imports could each replace it, or one could archive the other's
    // in-progress replacement. Unrelated names are unaffected; an adapter that cannot probe keeps today's
    // behavior.
    let name: string | null = null;
    if (this.deps.tmuxAdapter?.probeSession) {
      try {
        const parsed = PodRigSpecCodec.parse(rigSpecYaml) as { name?: unknown };
        name = typeof parsed?.name === "string" ? parsed.name : null;
      } catch { /* the import below reports the parse error */ }
    }
    if (!name) return this.instantiateBuilding(rigSpecYaml, rigRoot, opts);
    let inFlight = importsInFlight.get(this.db);
    if (!inFlight) importsInFlight.set(this.db, (inFlight = new Set()));
    if (inFlight.has(name)) {
      return { ok: false, code: "generation_unconfirmed", message: `Another import of rig "${name}" is in progress. Nothing was created; retry once it finishes.` };
    }
    inFlight.add(name);
    try {
      return await this.instantiateBuilding(rigSpecYaml, rigRoot, opts);
    } finally {
      inFlight.delete(name);
    }
  }

  /** {@link instantiateOnce}, with the new rig marked as still being built from its creation until every seat and edge
   *  has been written (#2871), so a seat that asks who's on its team in between is told the team isn't complete yet. */
  private async instantiateBuilding(rigSpecYaml: string, rigRoot: string, opts?: Parameters<PodRigInstantiator["instantiate"]>[2]) {
    const marked: string[] = [];
    let rosterComplete = false;
    const recordCreated: RecordCreated = (rigId, nodeId) => {
      if (nodeId === undefined) { markRigBuilding(this.db, rigId); marked.push(rigId); }
      opts?.recordCreated?.(rigId, nodeId);
    };
    let outcome: InstantiateOutcome;
    try {
      outcome = await this.instantiateOnce(rigSpecYaml, rigRoot, { ...opts, recordCreated, recordRosterComplete: () => { rosterComplete = true; } });
    } finally {
      for (const rigId of marked) unmarkRigBuilding(this.db, rigId);
    }
    // #3395: the launch arms the seat-pool job of each model member with a block
    if (outcome.ok) {
      const armed = this.armSeatPools(outcome.result.rigId);
      if (armed.length) outcome.result.warnings = [...(outcome.result.warnings ?? []), ...armed];
    }
    if (outcome.ok && rosterComplete && this.deps.rosterReadyNotice) {
      try {
        const nodes = this.deps.rigRepo.getRig(outcome.result.rigId)!.nodes;
        const agents = new Set(nodes.filter(node => node.runtime !== "terminal").map(node => node.logicalId));
        const sessions = outcome.result.nodes.flatMap(node => node.status === "launched" && node.sessionName && agents.has(node.logicalId) ? [node.sessionName] : []);
        const warnings = await this.deps.rosterReadyNotice(outcome.result.rigId, sessions);
        if (warnings.length) outcome.result.warnings = [...(outcome.result.warnings ?? []), ...warnings];
      } catch (error) {
        outcome.result.warnings = [...(outcome.result.warnings ?? []), `Roster-ready notification is unconfirmed: ${error instanceof Error ? error.message : String(error)}`];
      }
    }
    return outcome;
  }

  private async instantiateOnce(rigSpecYaml: string, rigRoot: string, opts?: { nonInterruptive?: boolean; cwdOverride?: string; plannedProjectRoots?: import("./cwd-resolution.js").PlannedProjectRoots; env?: SeatEnv; installRoot?: string; force?: boolean; recordCreated?: RecordCreated; recordRosterComplete?: () => void; prelaunchHook?: (rigId: string, replacedRigIds: readonly string[]) => Promise<{ ok: true; rollback?: () => Promise<void> } | { ok: false; code: string; message: string; retainRig?: boolean }> }): Promise<InstantiateOutcome> {
    // 1. Parse + validate
    let rigSpec: PodRigSpec;
    try {
      const raw = PodRigSpecCodec.parse(rigSpecYaml);
      const validation = PodRigSpecSchema.validate(raw);
      if (!validation.valid) {
        return { ok: false, code: "validation_failed", errors: validation.errors };
      }
      rigSpec = PodRigSpecSchema.normalize(raw as Record<string, unknown>);
    } catch (err) {
      return { ok: false, code: "validation_failed", errors: [(err as Error).message] };
    }

    // 1b. S5b running-name guard (OPR.0.5.4.11) — THE rig-up path (the 08-26
    // duplicate specimen's path). Fires before preflight/create/launch: a
    // RUNNING same-name rig refuses with the teaching error and spends nothing;
    // all-stopped generations pass through (name reuse unchanged).
    const nameGuard = checkRunningNameGuard({
      findRigsByName: (n) => this.deps.rigRepo.findRigsByName(n),
      countRunningSessions: makeRunningSessionCounter(this.db),
    }, rigSpec.name);
    if (!nameGuard.ok) return nameGuard;

    // 2. Preflight
    const preflight = await rigPreflight({ rigSpecYaml, rigRoot, includeModelWarnings: false, cwdOverride: opts?.cwdOverride, plannedProjectRoots: opts?.plannedProjectRoots, envOverride: opts?.env, fsOps: this.deps.fsOps, skillsRoot: this.resolveSkillsRoot(), ...this.systemWorldResolutionContext(), exec: this.deps.exec, claudeActivityAssets: this.deps.claudeActivityAssets });
    if (!preflight.ready) {
      return { ok: false, code: "preflight_failed", errors: preflight.errors, warnings: preflight.warnings };
    }

    // 3. Compute launch order from edges (rejects cycles)
    //
    // OPR.0.3.2.22 Bug 2: this MUST run BEFORE createRig. Pre-fix, a
    // cycle in the spec left an orphan stopped-state rig record because
    // createRig had already committed before the cycle check ran. The
    // operator-facing consequence was the "ambiguous library-spec vs
    // restore-target" UX trap on the very next `rig up <builtin>` retry.
    let launchOrder: string[];
    try {
      launchOrder = computePodLaunchOrder(rigSpec);
    } catch (err) {
      return { ok: false, code: "cycle_error", message: (err as Error).message };
    }

    // 4. Create rig (after cycle check passes)
    // #141: an explicit YAML import replacing a same-name rig archives the prior generations once they
    // are confirmed stopped, atomically with creating the replacement, so they stop claiming its seat
    // names. A same-name generation that can't be confirmed stopped is kept, and nothing is created.
    let archivedGenerations: string[] = [];
    const tmuxProbe = this.deps.tmuxAdapter?.probeSession?.bind(this.deps.tmuxAdapter);
    const priorGenerations = tmuxProbe ? this.deps.rigRepo.findUnarchivedRigsByName(rigSpec.name).map((rig) => rig.id) : [];
    if (priorGenerations.length > 0) {
      const stopped = await confirmStoppedGenerations(this.db, priorGenerations, tmuxProbe!, this.deps.tmuxAdapter?.startServer?.bind(this.deps.tmuxAdapter), this.deps.readProcessCensus);
      if (!stopped.ok) {
        return {
          ok: false,
          code: "generation_unconfirmed",
          message:
            `A rig named "${rigSpec.name}" already exists (${stopped.rigId}), and OpenRig could not confirm it is stopped: ` +
            `${stopped.reason}. Nothing was created. Restore it with 'rig up ${rigSpec.name}', ` +
            `or archive it first with 'rig archive ${stopped.rigId}'.`,
        };
      }
      archivedGenerations = stopped.rigIds;
    }
    let retiredJobs: RetiredDeclaredJob[] = [];
    const restoreArchived = () => {
      for (const id of archivedGenerations) this.deps.rigRepo.unarchiveRig(id);
      // #4398: the restored rig's declared jobs come back too, with their ids, stops and timing.
      this.deps.declaredWatchdogs?.restoreRetired(retiredJobs);
    };

    let rigId: string;
    let createdRigId: string | null = null;
    try {
      const create = this.db.transaction(() => {
        if (tmuxProbe) {
          // #141: apply the stopped decision only to the same-name rigs it was made for, and archive
          // only rows this import changes, so a rollback restores exactly what it archived.
          const current = this.deps.rigRepo.findUnarchivedRigsByName(rigSpec.name).map((rig) => rig.id).sort();
          if (current.join(",") !== [...priorGenerations].sort().join(",")) throw new GenerationChanged(rigSpec.name);
          for (const id of archivedGenerations) {
            if (makeRunningSessionCounter(this.db)(id) > 0 || !this.deps.rigRepo.archiveRig(id)) throw new GenerationChanged(rigSpec.name);
          }
        }
        const rig = this.deps.rigRepo.createRig(rigSpec.name, opts?.installRoot);
        // Grouping must persist with creation, so a missing migration leaves no partial rig.
        this.persistRigSeatSlice(rig.id, rigSpec, rigRoot);
        const retired = this.persistRigWatchdogs(rig.id, rigSpec);
        opts?.recordCreated?.(rig.id);
        return { rig, retired };
      });
      const { rig, retired } = create();
      retiredJobs = retired;
      rigId = rig.id;
      createdRigId = rig.id;
      const nonInterruptive = opts?.nonInterruptive ?? rigSpec.nonInterruptive;
      if (nonInterruptive !== undefined) this.deps.rigRepo.setRigNonInterruptive(rigId, nonInterruptive);
      // PL-007: persist typed workspace block (when declared) on the rig
      // record. Whoami / node-inventory read it via getRigWorkspace().
      if (rigSpec.workspace) {
        this.deps.rigRepo.setRigWorkspace(rigId, rigSpec.workspace);
      }
      // #25: the second rig-persist site (see materializeValidatedSpec).
      if (rigSpec.managedBlocks?.["claude-code"]) {
        this.deps.rigRepo.setRigClaudeManagedBlockFile(rigId, rigSpec.managedBlocks["claude-code"]);
      }
      this.persistRigStartupLayers(rigId, rigSpec, rigRoot);
      // OPR.0.4.8.3 Seam B: the SECOND rig-persist site (bootstrap instantiate path) —
      // both sites must write or the rig ref silently drops on one instantiate path.
      // Guard-F1: resolved rig attachment persists here too (declaringDir = rigRoot).
      if (rigSpec.env) this.deps.rigRepo.setRigEnv(rigId, rigSpec.env);
      if (rigSpec.permissionPolicy) {
        this.deps.rigRepo.setRigPermissionPolicy(rigId, rigSpec.permissionPolicy);
        const rigAttachment = resolvePermissionPolicyAttachment(rigSpec.permissionPolicy, rigRoot, {
          readFile: (p) => this.deps.fsOps.readFile(p),
        });
        this.deps.rigRepo.setRigPolicyProvenance(rigId, {
          origin: rigAttachment.origin,
          resolvedTarget: rigAttachment.resolvedTarget ?? null,
          declaringDir: rigAttachment.origin === "custom" ? rigRoot : null,
          launchPosture: rigAttachment.launchPosture,
        });
      }
    } catch (err) {
      if (err instanceof GenerationChanged) return { ok: false, code: "generation_unconfirmed", message: err.message };
      // #141: a replacement that failed to finish creating must not leave the prior generation hidden.
      if (createdRigId && archivedGenerations.length > 0) { this.deps.rigRepo.deleteRig(createdRigId); restoreArchived(); }
      return { ok: false, code: "instantiate_error", message: (err as Error).message };
    }

    // 5. Create pods + nodes + edges, then launch in topological order
    const nodeResults: { logicalId: string; status: "launched" | "failed" | "attention_required"; code?: string; error?: string; evidence?: string; sessionName?: string }[] = [];
    const nodeIdMap: Record<string, string> = {}; // "pod.member" -> node DB id
    const launchedSessionNames: string[] = []; // Track for orphan cleanup on total failure
    const podInstantiateWarnings = preflight.warnings;
    for (const id of archivedGenerations) {
      podInstantiateWarnings.push(`Archived the stopped earlier "${rigSpec.name}" rig ${id}; its records are kept. Restore it with: rig unarchive ${id}`);
    }

    // OPR.0.5.3.6 (r2-B1) — instantiate() is the REAL rig-up door (/api/up →
    // bootstrap → here), and like the rig-persist sites above, BOTH
    // instantiation paths must install or defaults silently drop on one of
    // them (materializeValidatedSpec carries the same guarded block). Runs
    // BEFORE node launch so seats can read their defaults from first boot.
    // Best-effort, doubly guarded: the installer itself never throws, and this
    // wrapper makes even a broken injected fsOps a named warning, never a
    // failed rig.
    if (this.deps.topologyRootResolver) {
      try {
        const defaults = installTopologyDefaults({
          specDir: rigRoot,
          rigName: rigSpec.name,
          podIds: rigSpec.pods.map((pod) => pod.id),
          topologyRoot: this.deps.topologyRootResolver(),
        });
        for (const f of defaults.failed) {
          podInstantiateWarnings.push(`topology-defaults: could not install ${f.path}: ${f.error}`);
        }
      } catch (err) {
        podInstantiateWarnings.push(`topology-defaults: installer failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Store per-member context for deferred launch
    const memberContext = new Map<string, { pod: typeof rigSpec.pods[0]; member: typeof rigSpec.pods[0]["members"][0]; podId: string; nodeId: string; resolveResult: any; configResult: any }>();

    // Phase 1: Create all pods and collect member entries
    const podIdMap: Record<string, string> = {}; // pod.id -> DB pod id
    const memberEntries: Array<{ pod: typeof rigSpec.pods[0]; member: typeof rigSpec.pods[0]["members"][0]; podId: string; qualifiedId: string }> = [];

    for (const pod of rigSpec.pods) {
      let podId: string;
      try {
        const podRecord = this.deps.podRepo.createPod(rigId, pod.id, pod.label, {
          summary: pod.summary,
          continuityPolicyJson: pod.continuityPolicy ? JSON.stringify(pod.continuityPolicy) : undefined,
        });
        podId = podRecord.id;
        podIdMap[pod.id] = podId;
      } catch (err) {
        nodeResults.push(...pod.members.map((m) => ({ logicalId: `${pod.id}.${m.id}`, status: "failed" as const, error: `Pod creation failed: ${(err as Error).message}` })));
        continue;
      }
      for (const member of pod.members) {
        memberEntries.push({ pod, member, podId, qualifiedId: `${pod.id}.${member.id}` });
      }
    }

    // Sort members by topological launch order
    const orderMap = new Map(launchOrder.map((id, i) => [id, i]));
    memberEntries.sort((a, b) => (orderMap.get(a.qualifiedId) ?? 999) - (orderMap.get(b.qualifiedId) ?? 999));

    // Prelaunch hook: service gate runs after topology setup, before any node launch.
    //
    // OPR.0.3.2.22 Bug 2: if the hook fails, roll back the rig record so
    // the spec name is left free for a clean retry. Pods rely on rigs
    // via ON DELETE CASCADE so deleting the rig is sufficient.
    let rollbackServices: (() => Promise<void>) | undefined;
    if (opts?.prelaunchHook) {
      const hookResult = await opts.prelaunchHook(rigId, archivedGenerations);
      if (!hookResult.ok) {
        if (!hookResult.retainRig) {
          this.deps.rigRepo.deleteRig(rigId);
          restoreArchived();
        }
        return { ok: false, code: hookResult.code === "compose_project_conflict" ? "compose_project_conflict" : hookResult.code === "project_cwd_failed" ? "project_cwd_failed" : "service_boot_failed", message: hookResult.message };
      }
      rollbackServices = hookResult.rollback;
    }

    // Phase 2: Process members in launch order. Reuse one worker, but no scanScope:
    // an earlier member's startup can change the skills a later member resolves.
    await withNodeConfigResolver(async resolveConfig => {
      for (const { pod, member, podId, qualifiedId } of memberEntries) {

        // Terminal fast-path: skip agent resolution and profile resolution
        if (member.agentRef === "builtin:terminal") {
          const termResult = await this.processTerminalMember(
            rigId, rigSpec, rigRoot, pod, member, podId, qualifiedId, nodeIdMap, launchedSessionNames, podInstantiateWarnings, opts?.cwdOverride, opts?.env, opts?.recordCreated,
          );
          nodeResults.push(termResult);
          continue;
        }

        // Resolve agent ref
        const resolveResult = resolveAgentRef(member.agentRef, rigRoot, this.deps.fsOps);
        if (!resolveResult.ok) {
          const msg = resolveResult.code === "validation_failed"
            ? (resolveResult as { errors: string[] }).errors.join("; ")
            : (resolveResult as { error: string }).error;
          nodeResults.push({ logicalId: qualifiedId, status: "failed", error: msg });
          continue;
        }

        // Resolve node config (profile + precedence)
        const configResult = await resolveConfig({
          baseSpec: resolveResult.resolved,
          importedSpecs: resolveResult.imports,
          collisions: resolveResult.collisions,
          profileName: member.profile,
          specRoot: rigRoot,
          cwdOverride: opts?.cwdOverride,
          member,
          pod,
          rig: rigSpec,
          skillsRoot: this.resolveSkillsRoot(),
          ...this.systemWorldResolutionContext(),
        }).catch(failedLaunchResolution);
        if (!configResult.ok) {
          nodeResults.push({ logicalId: qualifiedId, status: "failed", error: configResult.errors.join("; ") });
          continue;
        }

        // Create node
        const createUnit = this.db.transaction(() => {
          const node = this.deps.rigRepo.addNode(rigId, qualifiedId, {
            // A seat a spec materializes launches Claude in Claude's own mode by default (migration 214).
            nativePermissionDefault: true,
            // OPR.0.4.6.FAC1 (VM-caught): the pod-aware bootstrap
            // instantiate-from-YAML path (`rig up <spec>`) creates agent
            // nodes via this INLINE addNode, NOT createMemberNode — so
            // it needs its own role wire or every up'd rig persists
            // role=NULL and role→seat resolution can never match. This
            // is the FOURTH node-creation site (materialize/expand/
            // add_member share createMemberNode; this one does not); the
            // C1 sibling-layer sweep missed it because its tests
            // exercised the createMemberNode paths, not bootstrap.
            role: member.role,
            runtime: member.runtime,
            model: member.model ?? configResult.config.model,
            effort: member.effort ?? configResult.config.effort,
            advisor: configResult.config.advisor,
            codexConfigProfile: member.codexConfigProfile,
            // OPR.0.4.8.3 Seam B: bootstrap inline addNode is the FOURTH node-creation
            // site (see the role wire note above) — same member-ref persistence as
            // createMemberNode or `rig up <spec>` seats lose their policy ref.
            permissionPolicy: member.permissionPolicy,
            claudePermissions: member.claudePermissions,
            claudeAutoMode: member.claudeAutoMode,
            claudeDenyInsteadOfPrompting: member.claudeDenyInsteadOfPrompting,
            claudeDeniedMcpServers: member.claudeDeniedMcpServers,
            claudeTokenRef: member.claudeTokenRef,
            claudeMcp: member.claudeMcp,
            codexPermissions: member.codexPermissions,
            launchWrapper: member.launchWrapper,
            processLimits: effectiveProcessLimits(member.processLimits),
            statuslineThrottle: member.statuslineThrottle || null,
            claudeRemoteControl: member.claudeRemoteControl ?? null,
            pool: memberPoolBlock(member),
            env: member.env,
            sessionSource: member.sessionSource,
            cwd: configResult.config.cwd,
            restorePolicy: configResult.config.restorePolicy,
            // #2940: the resolved value (member > profile > agent defaults), as for restore_policy.
            keepAlive: configResult.config.keepAlive,
            podId,
            agentRef: member.agentRef,
            profile: member.profile,
            label: member.label,
            resolvedSpecName: configResult.config.resolvedSpecName,
            resolvedSpecVersion: configResult.config.resolvedSpecVersion,
            resolvedSpecHash: configResult.config.resolvedSpecHash,
            agentSummary: configResult.config.agentSummary,
            launchRecipe: { version: 1, rigRoot, rigSpec },
          });
          // Guard multi-seat correction (16e853a7): node creation + required provenance
          // are ONE ATOMIC UNIT (SQLite savepoint). A setter fault rolls the INSERT back
          // too — under partial-success semantics the sibling may proceed, but a failed
          // member can never survive as a half-created node whose restore posture would
          // widen to the rig attachment. (Previously the row survived with provenance
          // null, and resolveRestorePosture fell through to rig full_bypass.)
          const bootstrapAttachment = this.resolveMemberPolicyAttachment(member.permissionPolicy, rigSpec.permissionPolicy, rigRoot);
          if (bootstrapAttachment) this.persistNodePolicyProvenanceStrict(node.id, bootstrapAttachment);
          opts?.recordCreated?.(rigId, node.id);
          const defaultWarning = new NativePermissionStore(this.deps.db).recordNewTeamDefault(node.id);
          if (defaultWarning) podInstantiateWarnings.push(defaultWarning);
          return node.id;
        });
        let nodeId: string;
        try {
          nodeId = createUnit.immediate();
          // nodeIdMap only AFTER the atomic unit succeeds (Guard contract item 2).
          nodeIdMap[qualifiedId] = nodeId;
        } catch (err) {
          nodeResults.push({ logicalId: qualifiedId, status: "failed", error: (err as Error).message });
          continue;
        }

        const launched = await this.launchExistingAgentMember({
          createCwd: true,
          rigId,
          rigSpec,
          rigRoot,
          cwdOverride: opts?.cwdOverride,
          envOverride: opts?.env,
          force: opts?.force,
          pod,
          member,
          qualifiedId,
          nodeId,
          resolveResult,
          configResult,
        });
        if (launched.sessionName) {
          launchedSessionNames.push(launched.sessionName);
        }
        if (launched.warnings?.length) {
          podInstantiateWarnings.push(...launched.warnings);
        }
        nodeResults.push({
          logicalId: qualifiedId,
          status: launched.status,
          code: launched.code,
          error: launched.error,
          evidence: launched.evidence,
          sessionName: launched.sessionName,
        });
      }
    });

    let edgesRecorded = true;
    // Create pod-local edges (after all members created)
    for (const pod of rigSpec.pods) {
      for (const edge of pod.edges) {
        const fromId = nodeIdMap[`${pod.id}.${edge.from}`];
        const toId = nodeIdMap[`${pod.id}.${edge.to}`] ?? (edge.kind === "escalates_to" && isEscalationTargetRef(edge.to) ? edge.to : undefined);
        const targetLabel = edge.kind === "escalates_to" && isEscalationTargetRef(edge.to) ? edge.to : `${pod.id}.${edge.to}`;
        if (fromId && toId) {
          try {
            this.deps.rigRepo.addEdge(rigId, fromId, toId, edge.kind);
          } catch (error) {
            edgesRecorded = false;
            podInstantiateWarnings.push(`Roster incomplete: edge ${pod.id}.${edge.from} -> ${targetLabel} (${edge.kind}) could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
          }
        } else {
          edgesRecorded = false;
          podInstantiateWarnings.push(`Roster incomplete: edge ${pod.id}.${edge.from} -> ${targetLabel} (${edge.kind}) could not be recorded because an endpoint is missing.`);
        }
      }
    }

    // Create cross-pod edges
    for (const edge of rigSpec.edges) {
      const fromId = nodeIdMap[edge.from];
      const toId = nodeIdMap[edge.to] ?? (edge.kind === "escalates_to" && isEscalationTargetRef(edge.to) ? edge.to : undefined);
      if (fromId && toId) {
        try {
          this.deps.rigRepo.addEdge(rigId, fromId, toId, edge.kind);
        } catch (error) {
          edgesRecorded = false;
          podInstantiateWarnings.push(`Roster incomplete: edge ${edge.from} -> ${edge.to} (${edge.kind}) could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        edgesRecorded = false;
        podInstantiateWarnings.push(`Roster incomplete: edge ${edge.from} -> ${edge.to} (${edge.kind}) could not be recorded because an endpoint is missing.`);
      }
    }

    if (edgesRecorded && Object.keys(nodeIdMap).length === rigSpec.pods.reduce((count, pod) => count + pod.members.length, 0)) {
      opts?.recordRosterComplete?.();
    }

    // #4398: a declaration whose target did not start stays unregistered, and says so; its target's next start registers it.
    if (this.deps.declaredWatchdogs && rigSpec.watchdogs?.length) {
      const started = new Set(nodeResults.filter((n) => n.status !== "failed").map((n) => n.logicalId));
      podInstantiateWarnings.push(...DeclaredWatchdogs.unstartedWarnings(rigSpec.watchdogs, started));
    }

    // OPR.0.3.2.CT (conveyor-trust-minimal-fix):
    // Distinguish recoverable attention_required (e.g., workspace trust
    // gate) from terminal failure. ANY attention_required node means
    // the rig is operator-recoverable — do NOT tear down. Only when
    // every node is TERMINALLY failed (status === "failed") does the
    // tear-down run, preserving the existing failure-cleanup behavior.
    //
    // For all-attention_required (no successful launch, no terminal
    // failure), surface an attention_required outcome that carries
    // the actionable per-node detail. The route returns a 3-part
    // error pointing the operator at the approve→resume path. Sessions
    // remain in startup_status='attention_required' so `rig ps` lists
    // them and tmux panes are NOT killed.
    const hasAttention = nodeResults.some((n) => n.status === "attention_required");
    const hasLaunched = nodeResults.some((n) => n.status === "launched");
    const allTerminal = nodeResults.length > 0 && nodeResults.every((n) => n.status === "failed");

    if (allTerminal) {
      let serviceCleanupError: string | undefined;
      const cleanup = async () => {
        this.deps.rigRepo.prepareNodeRemoval(Object.values(nodeIdMap));
        if (this.deps.tmuxAdapter) {
          for (const sessionName of launchedSessionNames) {
            if (this.deps.tmuxAdapter.probeSession) {
              let probe;
              try {
                probe = await this.deps.tmuxAdapter.probeSession(sessionName);
              } catch {
                return; // Unknown state: retain the rig for recovery.
              }
              if (probe.state === "absent") continue;
              if (probe.state !== "present") return;
            }
            const stopped = await this.deps.tmuxAdapter.killSession(sessionName);
            if (!stopped.ok && (stopped.code !== "session_not_found" || /no server running/i.test(stopped.message ?? ""))) return;
          }
        }
        try {
          await rollbackServices?.();
        } catch (error) {
          serviceCleanupError = `Service cleanup failed; rig ${rigId} retained for recovery: ${String(error)}`;
          return;
        }
        this.deps.rigRepo.deleteRig(rigId);
        restoreArchived();
      };
      const guard = this.deps.tmuxAdapter?.deliveryGuard;
      if (guard) await guard.lifecycle(Object.values(nodeIdMap), cleanup);
      else await cleanup();
      const details = nodeResults.map((n) => `${n.logicalId}: ${n.error ?? "unknown"}`).join("; ");
      return {
        ok: false, code: "instantiate_error",
        message: `all node launches/startups failed — ${details}${serviceCleanupError ? `; ${serviceCleanupError}` : ""}`,
      };
    }

    if (hasAttention && !hasLaunched) {
      // All-attention_required path — rig + sessions PRESERVED; no
      // tear-down. Inspect the session and reason to distinguish native
      // decisions from failed/exited runtimes before choosing recovery.
      const attentionNodes = nodeResults
        .filter((n) => n.status === "attention_required")
        .map((n) => ({
          logicalId: n.logicalId,
          sessionName: n.sessionName ?? "",
          evidence: n.evidence,
          reason: n.error ?? "node awaiting attention",
        }));
      // Emit rig.imported so callers see the rig exists; nodes are
      // attention_required, not "launched", so `rig ps` shows the
      // correct lifecycle state.
      try {
        this.deps.eventBus.emit({
          type: "topology.roster_recorded",
          rigId,
          intendedNodeIds: Object.values(nodeIdMap),
          source: "materialized_topology",
        });
        this.deps.eventBus.emit({ type: "rig.imported", rigId, specName: rigSpec.name, specVersion: rigSpec.version });
      } catch { /* best-effort */ }
      return {
        ok: false,
        code: "attention_required",
        message: `${attentionNodes.length} node${attentionNodes.length === 1 ? " requires" : "s require"} attention before becoming interactive. Inspect the affected sessions and reasons before choosing recovery.`,
        rigId,
        attentionNodes,
        // The seats are kept on this path, so their warnings reach the person too: a replacement's archive notice (#141)
        // and a one-off --env setting that stayed in a session.
        ...(podInstantiateWarnings.length > 0 ? { warnings: podInstantiateWarnings } : {}),
      };
    }

    // Emit rig.imported
    try {
      this.deps.eventBus.emit({
        type: "topology.roster_recorded",
        rigId,
        intendedNodeIds: Object.values(nodeIdMap),
        source: "materialized_topology",
      });
      this.deps.eventBus.emit({ type: "rig.imported", rigId, specName: rigSpec.name, specVersion: rigSpec.version });
    } catch { /* best-effort */ }

    // Carry sessionName + evidence through to InstantiateResult.nodes
    // so BootstrapOrchestrator can build AttentionNode[] in the mixed
    // launched+attention_required path (guard verdict
    // BLOCKER 1).
    const resultNodes = nodeResults.map((n) => ({
      logicalId: n.logicalId,
      status: n.status,
      error: n.error,
      sessionName: n.sessionName,
      evidence: n.evidence,
    }));

    return {
      ok: true,
      result: { rigId, specName: rigSpec.name, specVersion: rigSpec.version, nodes: resultNodes, warnings: podInstantiateWarnings.length > 0 ? podInstantiateWarnings : undefined },
    };
  }

  private async processTerminalMember(
    rigId: string,
    rigSpec: PodRigSpec,
    rigRoot: string,
    pod: PodRigSpec["pods"][0],
    member: RigSpecPodMember,
    podId: string,
    qualifiedId: string,
    nodeIdMap: Record<string, string>,
    launchedSessionNames: string[],
    warnings: string[],
    cwdOverride?: string,
    envOverride?: SeatEnv,
    recordCreated?: RecordCreated,
  ): Promise<{ logicalId: string; status: "launched" | "failed"; code?: string; error?: string }> {
    const effectiveCwd = resolveLaunchCwd(member.cwd, rigRoot, cwdOverride);
    // Create node with sentinel values
    let nodeId: string;
    try {
      nodeId = this.db.transaction(() => {
        const node = this.deps.rigRepo.addNode(rigId, qualifiedId, {
          // A seat a spec materializes launches Claude in Claude's own mode by default (migration 214).
          nativePermissionDefault: true,
          runtime: member.runtime,
          model: member.model,
          effort: member.effort,
          advisor: member.advisor,
          env: member.env,
          cwd: effectiveCwd,
          restorePolicy: "checkpoint_only",
          podId,
          agentRef: member.agentRef,
          profile: member.profile,
          label: member.label,
          // #3253: stored with the node, as for agent members, so a seat that never launches still shows its request.
          processLimits: effectiveProcessLimits(member.processLimits),
          // #2940: a terminal has no agent spec, so the member's own value is the resolved one.
          keepAlive: member.keepAlive === true,
          pool: memberPoolBlock(member),
          // The same recipe an agent member stores: it keeps the pod's declared defaults (on_demand, cold_start) for a
          // later member of the pod, here and after the spec file changes. The terminal itself stays checkpoint-only.
          launchRecipe: { version: 1, rigRoot, rigSpec },
        });
        recordCreated?.(rigId, node.id);
        return node.id;
      }).immediate(); // As createUnit (#4665): addNode reads the pod, then writes; the writer is reserved first.
      nodeIdMap[qualifiedId] = nodeId;
    } catch (err) {
      return { logicalId: qualifiedId, status: "failed", error: (err as Error).message };
    }

    const launched = await this.launchExistingTerminalMember({
      createCwd: true,
      rigId,
      rigSpec,
      rigRoot,
      cwdOverride,
      envOverride,
      pod,
      member,
      qualifiedId,
      nodeId,
    });
    if (launched.sessionName) {
      launchedSessionNames.push(launched.sessionName);
    }
    if (launched.warnings?.length) {
      warnings.push(...launched.warnings);
    }
    return {
      logicalId: qualifiedId,
      status: launched.status,
      code: launched.code,
      error: launched.error,
    };
  }

  private findMemberContext(
    rigSpec: PodRigSpec,
    qualifiedId: string,
  ): { pod: RigSpecPod; member: RigSpecPodMember } | null {
    const [podId, memberId] = qualifiedId.split(".", 2);
    if (!podId || !memberId) return null;
    const pod = rigSpec.pods.find((entry) => entry.id === podId);
    const member = pod?.members.find((entry) => entry.id === memberId);
    return pod && member ? { pod, member } : null;
  }

  /**
   * create-node primitive (OPR.0.3.3.24): mint a fresh node row for one member
   * (fresh stable id + fresh qualified logical id, `pod_id` = the given pod) plus
   * the matching `node.added` event. Extracted from materialize's loop so the
   * `add_member` converge op and a de-YAML'd `expand` create a member node
   * WITHOUT fabricating a synthetic rig spec. Identity-migration-FREE: addNode
   * mints a brand-new identity; nothing existing re-keys. The caller pushes the
   * returned `event` into its transaction's persisted-events list.
   */
  createMemberNode(input: {
    rigId: string;
    qualifiedId: string;
    member: RigSpecPodMember;
    podId: string;
    rigRoot: string;
    rigSpec: PodRigSpec;
    cwdOverride?: string;
  }) {
    const effectiveCwd = resolveLaunchCwd(input.member.cwd, input.rigRoot, input.cwdOverride);
    // Export and snapshot can run before launch. Resolve inherited Advisor values
    // during creation; launch still re-resolves the original spec for later edits.
    let advisor = resolveAdvisorModel(input.member.advisor);
    // #2940: keep_alive is stored resolved, like the Advisor. A member that declares it needs no agent spec.
    let keepAlive = input.member.keepAlive ?? false;
    const isAgent = input.member.agentRef !== "builtin:terminal";
    if (isAgent && (advisor === undefined || input.member.keepAlive === undefined)) {
      const resolved = resolveAgentRef(input.member.agentRef, input.rigRoot, this.deps.fsOps);
      const spec = resolved.ok ? resolved.resolved.spec : undefined;
      const profile = spec?.profiles[input.member.profile];
      if (advisor === undefined) {
        // Unchanged: an Advisor that has to come from the agent spec needs that spec.
        if (!resolved.ok) {
          throw new Error(resolved.code === "validation_failed" ? resolved.errors.join("; ") : resolved.error);
        }
        if (!profile) throw new Error(`Profile "${input.member.profile}" not found in spec "${spec!.name}"`);
        advisor = resolveAdvisorModel(undefined, profile.preferences?.advisor, spec!.defaults?.advisor);
      }
      // An agent spec that can't be read here doesn't stop creation (it didn't before): the seat's launch resolves it
      // again and stores the value (updateNodeResolvedConfig).
      if (spec) keepAlive = resolveKeepAlive(spec, profile, input.member);
    }
    const node = this.deps.rigRepo.addNode(input.rigId, input.qualifiedId, {
      // A seat a spec materializes launches Claude in Claude's own mode by default (migration 214).
      nativePermissionDefault: true,
      role: input.member.role,
      runtime: input.member.runtime,
      model: input.member.model,
      effort: input.member.effort,
      advisor,
      codexConfigProfile: input.member.codexConfigProfile,
      // OPR.0.4.8.3 Seam B: the member's OWN raw ref persists on the node (like role);
      // rig-level lives on the rig row; precedence applies at RESOLUTION, not storage.
      permissionPolicy: input.member.permissionPolicy,
      claudePermissions: input.member.claudePermissions,
      claudeAutoMode: input.member.claudeAutoMode,
      claudeDenyInsteadOfPrompting: input.member.claudeDenyInsteadOfPrompting,
      claudeDeniedMcpServers: input.member.claudeDeniedMcpServers,
      claudeTokenRef: input.member.claudeTokenRef,
      claudeMcp: input.member.claudeMcp,
      codexPermissions: input.member.codexPermissions,
      launchWrapper: input.member.launchWrapper,
      processLimits: effectiveProcessLimits(input.member.processLimits),
      statuslineThrottle: input.member.statuslineThrottle || null,
      claudeRemoteControl: input.member.claudeRemoteControl ?? null,
      pool: memberPoolBlock(input.member),
      env: input.member.env,
      sessionSource: input.member.sessionSource,
      cwd: effectiveCwd,
      restorePolicy: input.member.restorePolicy,
      keepAlive,
      podId: input.podId,
      agentRef: input.member.agentRef,
      profile: input.member.profile,
      label: input.member.label,
      launchRecipe: { version: 1, rigRoot: input.rigRoot, rigSpec: input.rigSpec },
    });
    const event = this.deps.eventBus.persistWithinTransaction({
      type: "node.added",
      rigId: input.rigId,
      nodeId: node.id,
      logicalId: input.qualifiedId,
    });
    return { node, event };
  }

  private launchValidatedMember(input: {
    rigId: string;
    rigSpec: PodRigSpec;
    rigRoot: string;
    pod: RigSpecPod;
    member: RigSpecPodMember;
    qualifiedId: string;
    nodeId: string;
    cwdOverride?: string;
    envOverride?: SeatEnv;
    resolveResult?: ReturnType<typeof resolveAgentRef>;
    processLimitsMode?: ProcessLimitsMode;
    createCwd?: boolean;
    launchCwd?: string;
    beforeNativeDispatch?: () => boolean;
    onSessionRegistered?: (sessionId: string) => void;
    /** Restore keeps its existing terminal and scrollback during the fresh harness launch. */
    keepPane?: string;
    /** The selected retained terminal name, paired with keepPane. */
    sessionName?: string;
  }) {
    return this.launchBinding(input);
  }

  /**
   * launch-binding primitive (OPR.0.3.3.24): given an already-created node and
   * its member context, bring it fully live — harness launch + startup
   * projection + delivery + readiness + `@rigged_*` metadata. Dispatches the
   * terminal vs agent launch path. Extracted as an independently-callable
   * primitive so launchMaterialized's loop, `expand`, and the `add_member`
   * converge op all launch a node WITHOUT fabricating a synthetic rig spec.
   * Behaviour is identical to the prior inline dispatch.
   */
  async launchBinding(input: {
    rigId: string;
    rigSpec: PodRigSpec;
    rigRoot: string;
    pod: RigSpecPod;
    member: RigSpecPodMember;
    qualifiedId: string;
    nodeId: string;
    cwdOverride?: string;
    envOverride?: SeatEnv;
    keepRecordedAdditions?: boolean;
    /** An agent spec the caller already resolved for this launch. */
    resolveResult?: ReturnType<typeof resolveAgentRef>;
    /** #3253: how the launch treats a process limit it can't apply (default fresh: refused). A restore passes "recovery". */
    processLimitsMode?: ProcessLimitsMode;
    /** A spec entry point: create the member's declared working folder if it isn't there yet (NodeLauncher's createCwd).
     *  A restore leaves it unset, so a saved folder missing on this machine isn't recreated. */
    createCwd?: boolean;
    /** A folder the person chose for this run (a restore's --cwd): the terminal starts there, not in the saved folder. */
    launchCwd?: string;
    /** #2940: an agent seat's last read before its native dispatch (startNode's beforeNativeLaunch); absent asks nothing. */
    beforeNativeDispatch?: () => boolean;
    /** Told the new session's id as soon as its row is committed (NodeLauncher's onSessionRegistered). */
    onSessionRegistered?: (sessionId: string) => void;
    /** Restore keeps its existing terminal and scrollback during the fresh harness launch. */
    keepPane?: string;
    /** The selected retained terminal name, paired with keepPane. */
    sessionName?: string;
  }): Promise<{ status: "launched" | "failed" | "attention_required"; code?: string; error?: string; evidence?: string; sessionName?: string;
    warnings?: string[]; retryable?: boolean; processLimits?: LaunchLimits; seatCatalogScanned?: true }> {
    return input.member.agentRef === "builtin:terminal"
      ? this.launchExistingTerminalMember(input)
      : this.launchExistingAgentMember(input);
  }

  /**
   * Rebuild a fresh pod-aware launch from the source captured at materialization.
   * A missing startup context means the daemon has no restorable startup
   * context for this seat; it does not by itself prove that no conversation
   * exists. It must not prevent a new harness from being started for a seat
   * whose validated launch recipe is available.
   */
  async launchPersistedFresh(
    rigId: string,
    nodeId: string,
    opts?: {
      processLimitsMode?: ProcessLimitsMode;
      /** A restore run's `--cwd`, used ahead of the saved folder for this launch only; the saved folder is unchanged. */
      cwdOverride?: string;
      /** #2940: asked again just before the native dispatch into the new shell (after configuration, shell and startup
       *  preparation are awaited); false dispatches nothing and the launch fails as a refused native start does. */
      beforeNativeDispatch?: () => boolean;
      /** #2940: told the new session's id as soon as its row is committed, as a restore's own launch is, so daemon start's
       *  automatic restore follows the session this replacement leaves (a keep_alive incident adopts it). */
      onSessionRegistered?: (sessionId: string) => void;
    /** Restore keeps its existing terminal and scrollback during the fresh harness launch. */
    keepPane?: string;
    /** The selected retained terminal name, paired with keepPane. */
    sessionName?: string;
    /** A model given for this launch only (a restore's `keepModel`): the member's model for this launch; the node and the
     *  recipe are unchanged. */
    model?: string;
    },
  ): Promise<{ status: "launched" | "failed" | "attention_required"; error?: string; evidence?: string; sessionName?: string; warnings?: string[];
    processLimits?: SeatProcessLimitsNotice; seatCatalogScanned?: true }> {
    const rig = this.deps.rigRepo.getRig(rigId);
    const node = rig?.nodes.find((candidate) => candidate.id === nodeId);
    if (!rig || !node) {
      return { status: "failed", error: `Node "${nodeId}" not found in rig "${rigId}".` };
    }

    const recipe = this.deps.rigRepo.getNodeLaunchRecipe(nodeId);
    if (!recipe) {
      return {
        status: "attention_required",
        error: `Fresh launch recipe unavailable for ${node.logicalId}; rematerialize the pod-aware rig before launching this seat.`,
      };
    }

    const context = this.findMemberContext(recipe.rigSpec, node.logicalId);
    if (!context) {
      return {
        status: "attention_required",
        error: `Fresh launch recipe for ${node.logicalId} does not contain its member definition.`,
      };
    }

    const member = { ...this.persistedMember(node, context.member), ...(opts?.model ? { model: opts.model } : {}) };

    // A fresh launch from the recipe runs no rig preflight, so the agent spec it resolves reports its own advisories.
    // The launch uses this same resolution rather than reading the spec again.
    const resolveResult = member.agentRef === "builtin:terminal" ? undefined : resolveAgentRef(member.agentRef, recipe.rigRoot, this.deps.fsOps);
    const launched = await this.launchValidatedMember({
      rigId,
      rigSpec: recipe.rigSpec,
      rigRoot: recipe.rigRoot,
      pod: context.pod,
      member,
      qualifiedId: node.logicalId,
      nodeId,
      // Preserve the resolved cwd from materialization, including a prior
      // --cwd-override, rather than silently falling back to process cwd.
      cwdOverride: opts?.cwdOverride ?? node.cwd ?? undefined,
      resolveResult,
      ...(opts?.processLimitsMode ? { processLimitsMode: opts.processLimitsMode } : {}),
      // A restore's saved folder missing on this machine isn't recreated. A --cwd the person gave for this run is where the
      // terminal starts (the launch otherwise starts in the saved folder), and it's created if it isn't there yet.
      ...(opts?.cwdOverride ? { launchCwd: opts.cwdOverride, createCwd: true } : {}),
      ...(opts?.beforeNativeDispatch ? { beforeNativeDispatch: opts.beforeNativeDispatch } : {}),
      ...(opts?.onSessionRegistered ? { onSessionRegistered: opts.onSessionRegistered } : {}),
      ...(opts?.keepPane ? { keepPane: opts.keepPane, ...(opts.sessionName ? { sessionName: opts.sessionName } : {}) } : {}),
    });
    const advisories = resolveResult?.ok ? agentSpecAdvisoryWarnings(node.logicalId, resolveResult) : [];
    // #3253: the recovery notice is what a restore reports; a fresh refusal's problem stays in the code and message.
    const { processLimits, ...rest } = launched;
    const notice = processLimits && "state" in processLimits ? { processLimits } : {};
    return advisories.length ? { ...rest, ...notice, warnings: [...advisories, ...(launched.warnings ?? [])] } : { ...rest, ...notice };
  }

  /** The recipe supplies the authored source, while the retained node row is the
   *  latest operator choice. Keep those choices authoritative across a restart. */
  private persistedMember(node: NonNullable<ReturnType<RigRepository["getRig"]>>["nodes"][number], recipeMember: RigSpecPodMember): RigSpecPodMember {
    // A seat moved with `rig seat set-runtime` runs on the node's runtime; its recipe still names the one it was
    // materialized for. The model, effort, advisor and Codex profile the recipe authored belong to that earlier runtime
    // (runtime-switch-materials drops them), so a moved seat takes these from the node, where the move stored its own.
    // One the node doesn't hold resolves from today's agent spec, as for any seat.
    const runtime = node.runtime ?? recipeMember.runtime;
    const moved = runtime !== recipeMember.runtime;
    return {
      ...recipeMember,
      runtime,
      ...(moved ? { model: undefined, effort: undefined, advisor: node.advisor ?? undefined, codexConfigProfile: undefined } : {}),
      launchWrapper: isLaunchWrapperRuntime(node.runtime) ? (node.launchWrapper ?? []) : undefined,
      // #3253: an unreadable stored value stays as stored (undefined keeps it, {} would clear it).
      processLimits: node.processLimitsError ? undefined : node.processLimits ? { ...node.processLimits } : {},
      claudeMcp: node.runtime === "claude-code" ? node.claudeMcp ?? undefined : undefined,
      claudeRemoteControl: node.runtime === "claude-code" ? node.claudeRemoteControl ?? undefined : undefined,
      // #3395: a launch from the recipe never re-applies the recipe's pool block over the one stored since.
      pool: undefined,
      unusablePool: undefined,
      ...(node.model !== null ? { model: node.model } : {}),
      ...(node.effort !== null && node.effort !== undefined ? { effort: node.effort } : {}),
      ...(node.codexConfigProfile !== null && node.codexConfigProfile !== undefined
        ? { codexConfigProfile: node.codexConfigProfile }
        : {}),
      ...(node.permissionPolicy !== null && node.permissionPolicy !== undefined
        ? { permissionPolicy: node.permissionPolicy }
        : {}),
      ...(node.env !== null && node.env !== undefined ? { env: node.env } : {}),
      ...(node.cwd !== null ? { cwd: node.cwd } : {}),
      ...(node.restorePolicy !== null ? { restorePolicy: node.restorePolicy } : {}),
      // #2940: the stored value is already resolved; carrying it as the member's keeps it across a restart.
      keepAlive: node.keepAlive === true,
      ...(node.sessionSource !== null && node.sessionSource !== undefined ? { sessionSource: node.sessionSource } : {}),
    };
  }

  /**
   * A seat's continuity strategy as its spec says today (its `compaction_strategy` and `mechanic`), for a start that is not
   * the first one: a restore (`rig up --existing`) or a fresh launch. A first start arms it from the spec directly; the others
   * come here, so a seat that selects `managed-compaction` or `apprentice-handover` keeps its notice across them.
   */
  async seatContinuityPolicy(rigId: string, nodeId: string): Promise<{ ok: true; compactionStrategy: CompactionStrategy; mechanic: string | undefined; runtime: string }
    | { ok: false; reason: string; silent?: true }> {
    const node = this.deps.rigRepo.getRig(rigId)?.nodes.find((candidate) => candidate.id === nodeId);
    // A seat with no launch recipe (an adopted or attached one) or no runtime never selected a strategy: nothing to arm, nothing to say.
    if (!node?.runtime || !this.deps.rigRepo.getNodeLaunchRecipe(nodeId)) return { ok: false, reason: "no launch recipe or runtime", silent: true };
    // A terminal-only seat is launched from `builtin:terminal`, which is not an agent spec: it selects no strategy, so there is nothing
    // to resolve and nothing to warn about, even though its materialized recipe is kept like any other seat's.
    if (node.runtime === "terminal") return { ok: false, reason: "a terminal seat selects no continuity strategy", silent: true };
    // Only a Claude agent is planned a notice (continuity-policy-materializer): for any other runtime the plan is empty whatever the spec says,
    // so its spec is not resolved (a Codex agent whose spec no longer resolves gets no warning about a notice it never had) and arming with the
    // default strategy still retires a job a Claude start left behind (#3579 R2).
    if (node.runtime !== "claude-code") return { ok: true, compactionStrategy: "default-compaction", mechanic: undefined, runtime: node.runtime };
    const seat = await this.resolvePersistedSeatConfig(rigId, nodeId);
    if (!seat.ok) return seat;
    return { ok: true, compactionStrategy: seat.config.compactionStrategy as CompactionStrategy, mechanic: seat.config.mechanic, runtime: node.runtime };
  }

  /**
   * A seat's skill selection as its spec says today, for a restore that follows skills (`on_restore: follow_source`):
   * resolved from its launch recipe the way a fresh launch of it would be, with the agent spec read from disk now.
   * Every skill its profile selects, and those whose resource follows its source, with the source's full path. When it
   * can't be resolved, says why; the restore then keeps the saved selection.
   */
  async seatSkillSelection(rigId: string, nodeId: string): Promise<{ ok: true; selection: SeatSkillSelection } | { ok: false; reason: string }> {
    const resolved = await this.resolvePersistedSeatConfig(rigId, nodeId);
    if (!resolved.ok) return resolved;
    const skills = resolved.config.selectedResources.skills;
    const selected = new Set(skills.map((skill) => skill.effectiveId));
    const loadoutIds = new Set((resolved.config.skillLoadout?.entries ?? []).map((entry) => entry.id));
    return { ok: true, selection: {
      selected,
      following: skills.filter((skill) => (skill.resource as SkillResource).onRestore === "follow_source").map((skill) => ({
        id: skill.effectiveId,
        source: nodePath.resolve(skill.sourcePath, (skill.resource as SkillResource).path),
      })),
      // `rig skill loadout --seat <seat> --apply` (discussion #5420): every skill the spec declares today, the agent spec's own
      // resources and the managed loadout, read as a launch reads them.
      declared: skills.filter((skill) => !loadoutIds.has(skill.effectiveId)).map((skill) => ({
        id: skill.effectiveId,
        source: nodePath.resolve(skill.sourcePath, (skill.resource as SkillResource).path),
      })),
      ...(resolved.config.skillLoadout ? { loadout: resolved.config.skillLoadout } : {}),
      // The startup files a launch installs as skills, each in the folder its source's own folder names (the adapters'
      // skill_install target), so `rig skill loadout --seat` counts them as declared. A startup file whose content decides
      // (`auto`) and that couldn't be read is still declared, never dropped: a skill by its name alone (a SKILL.md), or maybe
      // one, which only its content could say. Reading it as no skill would let an apply remove its saved copy.
      startupSkills: resolved.startupFiles().flatMap((file): NonNullable<SeatSkillSelection["startupSkills"]>[number][] => {
        const id = nodePath.basename(nodePath.dirname(file.absolutePath));
        if (file.deliveryHint === "skill_install") return [{ id, source: file.absolutePath }];
        if (file.deliveryHint !== "auto") return [];
        if (resolveConcreteHint(file.path, "", file.orientation) === "skill_install") return [{ id, source: file.absolutePath, unread: "skill" }];
        return resolveConcreteHint(file.path, "# SKILL", file.orientation) === "skill_install" ? [{ id, source: file.absolutePath, unread: "maybe" }] : [];
      }),
      // OpenRig's own packaged plugin skills follow the packaged source by default, so an upgrade's copy comes back.
      packaged: packagedSeatSkills(resolved.config.skillLoadout?.entries ?? [], selected),
      warnings: resolved.config.skillWarnings ?? [],
    } };
  }

  private async starterStartupFiles(ref: RigSpecPodMember["starterRef"]): Promise<ResolvedStartupFile[]> {
    if (!ref) return [];
    const { AgentStarterResolver } = await import("./agent-starter-resolver.js");
    return new AgentStarterResolver().resolveStarter(ref.name).files;
  }

  seatStartupSelection: import("./startup-selection.js").ResolveStartupSelection = async (rigId, nodeId) => {
    const node = this.deps.rigRepo.getRig(rigId)?.nodes.find(candidate => candidate.id === nodeId);
    const recipe = this.deps.rigRepo.getNodeLaunchRecipe(nodeId);
    const context = node && recipe ? this.findMemberContext(recipe.rigSpec, node.logicalId) : null;
    if (node && recipe && context && context.member.agentRef === "builtin:terminal") {
      const member = this.persistedMember(node, context.member);
      const layers = this.rigStartupLayers(recipe.rigSpec, recipe.rigRoot, rigId);
      return { ok: true, files: this.buildTerminalResolvedStartupFiles(layers, recipe.rigRoot, context.pod, member), guidance: [],
        actions: resolveStartup({ specStartup: { files: [], actions: [] }, profileStartup: undefined, rigCultureFile: layers.cultureFile,
          rigStartup: layers.startup, podStartup: context.pod.startup, memberStartup: member.startup, operatorStartup: undefined }).actions };
    }
    const resolved = await this.resolvePersistedSeatConfig(rigId, nodeId, "current");
    if (!resolved.ok) return resolved;
    const planned = planProjection({ ...resolved, fsOps: this.deps.fsOps });
    if (!planned.ok) return { ok: false, reason: planned.errors.join("; ") };
    return { ok: true, files: [...await this.starterStartupFiles(context?.member.starterRef), ...resolved.startupFiles()], guidance: planned.plan.entries.filter(entry => entry.category === "guidance"),
      actions: resolved.config.startup.actions };
  };

  /** Resolve today's recipe source for inspection without starting or changing the seat. */
  async inspectStartupActions(rigId: string, nodeId: string): Promise<StartupAction[] | null> {
    const node = this.deps.rigRepo.getRig(rigId)?.nodes.find(candidate => candidate.id === nodeId);
    const recipe = this.deps.rigRepo.getNodeLaunchRecipe(nodeId);
    if (!node || !recipe) return null;
    const context = this.findMemberContext(recipe.rigSpec, node.logicalId);
    if (!context) return null;
    const member = this.persistedMember(node, context.member);
    const layers = this.rigStartupLayers(recipe.rigSpec, recipe.rigRoot, rigId);
    if (member.agentRef === "builtin:terminal") return resolveStartup({ specStartup: { files: [], actions: [] }, profileStartup: undefined,
      rigCultureFile: layers.cultureFile, rigStartup: layers.startup, podStartup: context.pod.startup, memberStartup: member.startup, operatorStartup: undefined }).actions;
    const resolved = resolveAgentRef(member.agentRef, recipe.rigRoot, this.deps.fsOps);
    if (!resolved.ok) return null;
    const config = await resolveNodeConfigAsync({ baseSpec: resolved.resolved, importedSpecs: resolved.imports, collisions: resolved.collisions,
      profileName: member.profile, specRoot: recipe.rigRoot, cwdOverride: node.cwd ?? undefined, member, pod: context.pod,
      rig: this.withRigStartupLayers(recipe.rigSpec, layers), skillsRoot: this.resolveSkillsRoot(), ...this.systemWorldResolutionContext() }).catch(failedLaunchResolution);
    return config.ok ? config.config.startup.actions : null;
  }

  seatClaudeFragments: ResolveClaudeFragments = async (rigId, nodeId) => {
    const resolved = await this.resolvePersistedSeatConfig(rigId, nodeId, "current");
    if (!resolved.ok) return resolved;
    const input = { ...resolved, fsOps: this.deps.fsOps };
    const result = planProjection(input);
    if (!result.ok) return { ok: false, reason: result.errors.join("; ") };
    return { ok: true, entries: result.plan.entries.filter(isClaudeFragmentEntry) };
  };

  /** Resolve the saved launch recipe against the current spec for skills, Claude fragments and continuity. */
  private async resolvePersistedSeatConfig(rigId: string, nodeId: string, runtimeSource: "recipe" | "current" = "recipe") {
    const node = this.deps.rigRepo.getRig(rigId)?.nodes.find((candidate) => candidate.id === nodeId);
    if (!node) return { ok: false as const, reason: `node ${nodeId} not found` };
    const recipe = this.deps.rigRepo.getNodeLaunchRecipe(nodeId);
    if (!recipe) return { ok: false as const, reason: `${node.logicalId} has no launch recipe`, missingRecipe: true as const };
    const context = this.findMemberContext(recipe.rigSpec, node.logicalId);
    if (!context) return { ok: false as const, reason: `${node.logicalId}'s launch recipe does not contain its member definition` };
    const member = this.persistedMember(node, context.member);
    if (runtimeSource === "current" && node.runtime !== null) member.runtime = node.runtime;
    const resolved = resolveAgentRef(member.agentRef, recipe.rigRoot, this.deps.fsOps);
    if (!resolved.ok) return { ok: false as const, reason: resolved.code === "validation_failed" ? resolved.errors.join("; ") : resolved.error };
    // The rig's startup layers (its culture file and rig startup), as the launch resolves the seat (withRigStartupLayers),
    // so this resolution is the launch's own.
    const layers = this.rigStartupLayers(recipe.rigSpec, recipe.rigRoot, rigId);
    const config = await resolveNodeConfigAsync({ baseSpec: resolved.resolved, importedSpecs: resolved.imports, collisions: resolved.collisions,
      profileName: member.profile, specRoot: recipe.rigRoot, cwdOverride: node.cwd ?? undefined, member, pod: context.pod,
      rig: this.withRigStartupLayers(recipe.rigSpec, layers),
      skillsRoot: this.resolveSkillsRoot(), ...this.systemWorldResolutionContext() }).catch(failedLaunchResolution);
    if (!config.ok) return { ok: false as const, reason: config.errors.join("; ") };
    return { ok: true as const, config: config.config, collisions: resolved.collisions,
      // The startup files a launch of this seat delivers, built as the launch builds them; read only when asked. One whose
      // hint is `auto` and that can't be read keeps that hint here (a launch sends it as text), so a reader can tell it apart.
      startupFiles: () => this.buildResolvedStartupFiles(resolved.resolved.spec, specStartupRoot(resolved.resolved),
        resolved.resolved.spec.profiles[member.profile], layers, recipe.rigRoot, context.pod, member, { keepUnreadableAuto: true }) };
  }

  /** Whether a persisted recipe contains enough validated source to attempt a fresh launch. */
  canLaunchPersistedFresh(rigId: string, nodeId: string): boolean {
    const rig = this.deps.rigRepo.getRig(rigId);
    const node = rig?.nodes.find((candidate) => candidate.id === nodeId);
    if (!rig || !node) return false;
    const recipe = this.deps.rigRepo.getNodeLaunchRecipe(nodeId);
    return recipe ? this.findMemberContext(recipe.rigSpec, node.logicalId) !== null : false;
  }

  /**
   * OPR.0.4.8.3 Seam B — the ONE precedence + resolution point for a seat's permission
   * policy at launch: member ref > rig ref > absent (undefined = the env-driven floor).
   * Custom refs resolve relative to the rig root (the declaring RigSpec's directory in a
   * materialized rig). Returns undefined when no ref is attached at either level.
   */
  private resolveMemberPolicyAttachment(
    memberRef: string | undefined,
    rigRef: string | undefined | null,
    rigRoot: string,
  ): ResolvedPolicyAttachment | undefined {
    const ref = resolvePermissionPolicyRefValue(memberRef, rigRef);
    if (!ref) return undefined;
    return resolvePermissionPolicyAttachment(ref, rigRoot, {
      readFile: (p) => this.deps.fsOps.readFile(p),
    });
  }

  /** #4398: store the rig's `watchdogs:` list and retire the jobs of declarations it dropped, in the creating transaction,
   *  so a database without the migration refuses the rig instead of dropping the list. */
  private persistRigWatchdogs(rigId: string, rigSpec: PodRigSpec): RetiredDeclaredJob[] {
    this.deps.rigRepo.setRigWatchdogs(rigId, rigSpec.watchdogs ?? null);
    return this.deps.declaredWatchdogs?.retireUndeclared(rigId, rigSpec.name, rigSpec.watchdogs ?? []) ?? [];
  }

  /** Record a grouping default only at creation from the installed kernel templates. Restores and expansions keep
   *  their rig's stored choice; a copied/exported spec does not acquire built-in provenance from its name. */
  private persistRigSeatSlice(rigId: string, rigSpec: PodRigSpec, rigRoot: string): void {
    if (rigSpec.seatSlice) this.deps.rigRepo.setRigSeatSlice(rigId, rigSpec.seatSlice);
    else if (rigSpecRoot(rigRoot) === rigSpecRoot(nodePath.resolve(import.meta.dirname, "../../specs/rigs/launch/kernel"))) {
      this.deps.rigRepo.setBuiltinKernelSeatSlice(rigId);
    }
  }

  /** Store the rig's authored startup layers, with the absolute root their paths resolve against. */
  private persistRigStartupLayers(rigId: string, rigSpec: PodRigSpec, rigRoot: string): void {
    const podStartupFiles: Record<string, StartupFile[]> = Object.create(null);
    const podStartupActions: Record<string, import("./types.js").StartupBlock["actions"]> = Object.create(null);
    for (const pod of rigSpec.pods) {
      if (pod.startup?.files.length) podStartupFiles[pod.id] = pod.startup.files;
      if (pod.startup?.actions.length) podStartupActions[pod.id] = pod.startup.actions;
    }
    const hasPodFiles = Object.keys(podStartupFiles).length > 0;
    const hasMemberStartupFiles = rigSpec.pods.some(pod => pod.members.some(member => (member.startup?.files.length ?? 0) > 0));
    const hasPodActions = Object.keys(podStartupActions).length > 0;
    if (rigSpec.defaultOnboardingPack === undefined && !rigSpec.cultureFile && !rigSpec.startup
      && !hasPodFiles && !hasPodActions && !hasMemberStartupFiles) return;
    this.deps.rigRepo.setRigStartupLayers(rigId, {
      root: nodePath.resolve(rigRoot),
      cultureFile: rigSpec.cultureFile,
      startup: rigSpec.startup,
      defaultOnboardingPack: rigSpec.defaultOnboardingPack,
      ...(hasPodFiles ? { podStartupFiles } : {}),
      ...(hasPodActions ? { podStartupActions } : {}),
    });
  }

  /** Whether a runtime reads startup files at all. A terminal seat's adapter delivers nothing, and a community harness
   *  takes none (it only warns), so a missing file can't fail either; main adds them today and keeps doing so. */
  private runtimeTakesStartupFiles(runtime: string): boolean {
    return runtime !== "terminal" && !isCommunityHarnessRuntime(runtime);
  }

  /** Why an add must stop: a startup file the rig or the pod declared as required, or the rig's declared `culture_file`,
   *  that the add would inherit but cannot read. Empty when nothing is recorded (a rig created before the record, or
   *  one that declared nothing) or every such file reads. Optional files and files that apply only on restore are not checked. */
  private inheritedStartupFileErrors(rigId: string, rigName: string, podId?: string): string[] {
    const layers = this.deps.rigRepo.getRigStartupLayers(rigId);
    if (!layers) return [];
    const readable = (absolutePath: string): boolean => {
      try {
        this.deps.fsOps.readFile(absolutePath);
        return true;
      } catch {
        return false;
      }
    };
    const errors: string[] = [];
    const check = (path: string, owner: string, what: string): void => {
      const absolutePath = nodePath.resolve(layers.root, path);
      if (!readable(absolutePath)) {
        errors.push(`${what} "${path}" (${absolutePath}), declared by ${owner}, is missing or unreadable.`);
      }
    };
    const rigOwner = `rig "${rigName}"`;
    if (layers.cultureFile) check(layers.cultureFile, rigOwner, "The rig's culture_file");
    for (const f of layers.startup?.files ?? []) {
      if (f.required && f.appliesOn.includes("fresh_start")) check(f.path, rigOwner, "Required startup file");
    }
    for (const f of (podId ? layers.podStartupFiles?.[podId] : undefined) ?? []) {
      if (f.required && f.appliesOn.includes("fresh_start")) check(f.path, `pod "${podId}" of ${rigOwner}`, "Required startup file");
    }
    if (errors.length > 0) errors.push("No seat was added. Restore the file, then run the command again.");
    return errors;
  }

  /** The files a seat's pod contributes: the pod's own startup when the launching spec declares it (a declared seat),
   *  else the pod files recorded when the rig was created (a seat added to that pod), resolved against the rig's stored root. */
  private podStartupResolvedFiles(pod: RigSpecPod, rigLayers: RigStartupLayers, rigRoot: string): ResolvedStartupFile[] {
    if (pod.startup) {
      return pod.startup.files.map((f) => ({ ...f, absolutePath: nodePath.resolve(rigRoot, f.path), ownerRoot: rigRoot }));
    }
    return (rigLayers.podStartupFiles?.[pod.id] ?? []).map((f) => ({ ...f, absolutePath: nodePath.resolve(rigLayers.root, f.path), ownerRoot: rigLayers.root }));
  }

  /** The rig culture file and rig startup block a seat launches with, and the root they resolve against. The two are
   *  decided as a pair: a spec that declares either one supplies both (an undeclared one is absent), resolved against
   *  the spec's root; a spec that declares neither gets both as stored when the rig was created, against that root.
   *  Expand, add-member and first-start retry launch from a synthetic spec that declares neither, so an added seat gets
   *  the rig's layers as an original seat did. The onboarding override always belongs to the target rig. */
  private rigStartupLayers(rigSpec: PodRigSpec, rigRoot: string, rigId: string): RigStartupLayers {
    const saved = this.deps.rigRepo.getRigStartupLayers(rigId);
    if (rigSpec.cultureFile || rigSpec.startup) {
      return {
        root: rigRoot, cultureFile: rigSpec.cultureFile, startup: rigSpec.startup,
        defaultOnboardingPack: saved?.defaultOnboardingPack,
      };
    }
    return saved ?? { root: rigRoot };
  }

  /** The spec as the startup layering sees it: carrying the rig layers the seat launches with, and only those there
   *  are (#2454: a missing layer is no key, not a key whose value is undefined). */
  private withRigStartupLayers(rigSpec: PodRigSpec, layers: RigStartupLayers): PodRigSpec {
    const spec: PodRigSpec = { ...rigSpec };
    delete spec.cultureFile;
    delete spec.startup;
    if (layers.cultureFile !== undefined) spec.cultureFile = layers.cultureFile;
    if (layers.startup !== undefined) spec.startup = layers.startup;
    return spec;
  }

  /** Seam B Guard-F2: the STRICT materialize/add-member persist — provenance here is
   *  LOAD-BEARING restart state; a real write failure must fail the surrounding
   *  transaction, never commit a node without it. (The repository setter itself still
   *  no-ops on pre-057 legacy fixture DBs — that narrow compatibility is preserved.) */
  private persistNodePolicyProvenanceStrict(nodeId: string, attachment: ResolvedPolicyAttachment): void {
    this.deps.rigRepo.setNodePolicyProvenance(nodeId, {
      origin: attachment.origin,
      resolvedTarget: attachment.resolvedTarget ?? null,
      declaringDir: attachment.declaringDir ?? null,
      launchPosture: attachment.launchPosture,
    });
  }

  /** Seam B: the LAUNCH-time refresh stays best-effort (idempotent re-write on an already-
   *  materialized node; a transient failure must not block a launch). */
  private persistNodePolicyProvenance(nodeId: string, attachment: ResolvedPolicyAttachment): void {
    try {
      this.persistNodePolicyProvenanceStrict(nodeId, attachment);
    } catch { /* best-effort on launch refresh only */ }
  }

  private async launchExistingAgentMember(input: {
    rigId: string;
    rigSpec: PodRigSpec;
    rigRoot: string;
    pod: RigSpecPod;
    member: RigSpecPodMember;
    qualifiedId: string;
    nodeId: string;
    cwdOverride?: string;
    /** One-off `rig up --env` values for this launch; not saved with the seat. */
    envOverride?: SeatEnv;
    /** P20 atom-4 — operator override: overwrite operator-edited (operator_conflict)
     *  projection targets instead of protecting them. Absent = protect (safe default). */
    force?: boolean;
    resolveResult?: ReturnType<typeof resolveAgentRef> extends infer T ? T : never;
    configResult?: ResolutionResult;
    /** The first-start retry's member carries only retained fields, not the launch additions: keep the ones the first
     *  start recorded rather than read an empty request as "none". */
    keepRecordedAdditions?: boolean;
    processLimitsMode?: ProcessLimitsMode;
    createCwd?: boolean;
    launchCwd?: string;
    beforeNativeDispatch?: () => boolean;
    onSessionRegistered?: (sessionId: string) => void;
    /** Restore keeps its existing terminal and scrollback during the fresh harness launch. */
    keepPane?: string;
    /** The selected retained terminal name, paired with keepPane. */
    sessionName?: string;
  }): Promise<{ status: "launched" | "failed" | "attention_required"; code?: string; error?: string; evidence?: string; sessionName?: string; warnings?: string[];
    retryable?: boolean; processLimits?: LaunchLimits; seatCatalogScanned?: true;
    claudeDeniedMcpServersLaunched?: StartupResult["claudeDeniedMcpServersLaunched"] }> {
    const guard = this.deps.tmuxAdapter?.deliveryGuard;
    if (guard && !guard.ownsLifecycle(input.nodeId)) {
      return guard.lifecycle([input.nodeId], () => this.launchExistingAgentMember(input));
    }
    try { this.deps.nodeLauncher.finishPendingSeatRename(input.nodeId); }
    catch (error) { return { status: "failed", code: "seat_path_move_pending", error: `Seat path move is unfinished; nothing launched: ${String(error)}` }; }
    const resolveResult = input.resolveResult ?? resolveAgentRef(input.member.agentRef, input.rigRoot, this.deps.fsOps);
    if (!resolveResult.ok) {
      const msg = resolveResult.code === "validation_failed"
        ? (resolveResult as { errors: string[] }).errors.join("; ")
        : (resolveResult as { error: string }).error;
      return { status: "failed", error: msg };
    }

    const rigLayers = this.rigStartupLayers(input.rigSpec, input.rigRoot, input.rigId);
    const configResult = input.configResult ?? await resolveNodeConfigAsync({
      baseSpec: resolveResult.resolved,
      importedSpecs: resolveResult.imports,
      collisions: resolveResult.collisions,
      profileName: input.member.profile,
      specRoot: input.rigRoot,
      cwdOverride: input.cwdOverride,
      member: input.member,
      pod: input.pod,
      rig: this.withRigStartupLayers(input.rigSpec, rigLayers),
      skillsRoot: this.resolveSkillsRoot(),
      ...this.systemWorldResolutionContext(),
    }).catch(failedLaunchResolution);
    if (!configResult.ok) {
      return { status: "failed", error: configResult.errors.join("; ") };
    }

    // A selection the planner would refuse is refused before the terminal exists: nothing to clean up, and the other seats launch.
    const unplannable = projectionRejections(configResult.config, resolveResult.collisions);
    if (unplannable.length > 0) return { status: "failed", error: unplannable.join("; ") };

    this.updateNodeResolvedConfig(input.nodeId, configResult.config);

    // OPR.0.4.8.3 Seam B: resolve the seat's permission-policy attachment once for this
    // launch (member > rig precedence; declaring dir = the rig root, where the declaring
    // RigSpec + its relative policy files live). Also persists restart-stable provenance.
    // R2 HIGH-1: the LIVE binding must AGREE with persisted provenance — structured
    // add-member/expansion launch with a SYNTHETIC minimal spec (no rig-level ref), so
    // when the in-memory spec resolves nothing, the PERSISTED node provenance (written in
    // the creation tx) and then the PERSISTED rig attachment are the binding's truth.
    const policyAttachment = this.resolveMemberPolicyAttachment(input.member.permissionPolicy, input.rigSpec.permissionPolicy, input.rigRoot);
    if (policyAttachment) this.persistNodePolicyProvenance(input.nodeId, policyAttachment);
    // R2 terminal (954d97a0): TRUE ABSENCE binds the locked MINIMUM FLOOR explicitly
    // (README v4 "DEFAULT IF NONE ATTACHED = the minimum floor"; FINAL2) — ambient
    // OPENRIG_YOLO must never widen a seat with no attachment. Absence stays honest
    // (no fabricated attachment/provenance); only the lifecycle BINDING is explicit.
    const launchPosture = policyAttachment?.launchPosture
      ?? this.deps.rigRepo.getNodePolicyProvenance(input.nodeId)?.launchPosture
      ?? this.deps.rigRepo.getRigPolicyProvenance(input.rigId)?.launchPosture
      ?? "floor";

    const sessionNameErrors = validateSessionComponents(input.pod.id, input.member.id, input.rigSpec.name);
    if (sessionNameErrors.length > 0) {
      return { status: "failed", error: sessionNameErrors.join("; ") };
    }

    // A retained pane keeps the name selected by restore, including an adopted name.
    const canonicalSessionName = input.keepPane && input.sessionName
      ? input.sessionName : deriveCanonicalSessionName(input.pod.id, input.member.id, input.rigSpec.name);
    const keptSkillWarnings: string[] = [];
    const earlyRejections: string[] = [];
    // OPR.0.7.0.13 — a team seat's skills go to storage OpenRig owns for this rig and logical seat, not into the
    // person's project: for Claude, reached through the seat's own plugin; for Codex, through the catalog its per-seat
    // startup text delivers. Made for every Claude and Codex seat, so profile skills land there even with no loadout.
    const seatRuntime = configResult.config.runtime === "claude-code" || configResult.config.runtime === "codex" || configResult.config.runtime === "omp-tui" ? configResult.config.runtime : undefined;
    const seatSkills = seatRuntime ? seatSkillPaths({ rigId: input.rigId, logicalId: input.qualifiedId, storageKey: seatStorageKey(this.deps.rigRepo.db, input.nodeId), runtime: seatRuntime }) : undefined;
    let loadoutReceipts = 0;
    if (seatSkills && seatRuntime === "claude-code") {
      keptSkillWarnings.push(...ensureSeatSkillPlugin(seatSkills));
      // OPR.0.7.0.9 — the member's own agent, prompt file and plugin folders, copied into the seat's storage. Asking for
      // none removes an earlier request. A missing or refused source fails this seat by name; the rest still launch.
      // #2044 — its plugin channels are recorded beside them (names only, nothing copied).
      const beside = (path: string) => nodePath.resolve(input.rigRoot, path);
      const prepared = input.keepRecordedAdditions ? { ok: true as const, notes: [] } : prepareSeatLaunchAdditions(seatSkills, {
        ...(input.member.agentFile ? { agentFile: beside(input.member.agentFile) } : {}),
        ...(input.member.appendSystemPromptFile ? { appendSystemPromptFile: beside(input.member.appendSystemPromptFile) } : {}),
        ...(input.member.pluginDirs?.length ? { pluginDirs: input.member.pluginDirs.map(beside) } : {}),
        ...(input.member.pluginChannels?.length ? { pluginChannels: input.member.pluginChannels } : {}),
      });
      // A linked seat-storage ancestor: the seat starts without its additions, each named; nothing goes through the link.
      // A missing or refused source still fails the seat.
      const linked = !prepared.ok && prepared.code === "seat_storage_refused" ? seatSkillLocation(seatSkills).refuseMutation?.() : undefined;
      if (!prepared.ok && !linked) return { status: "failed", error: prepared.message, sessionName: canonicalSessionName };
      if (linked) {
        const asked = [input.member.agentFile, input.member.appendSystemPromptFile, ...(input.member.pluginDirs ?? []), ...(input.member.pluginChannels ?? [])].filter((ref): ref is string => !!ref);
        for (const ref of asked) keptSkillWarnings.push(`seat_launch_addition_not_delivered: ${ref}: ${linked}; the seat starts without it`);
      }
      keptSkillWarnings.push(...(prepared.ok ? prepared.notes ?? [] : []));
    }
    if (seatSkills && seatRuntime === "codex") {
      // A catalog that can't be written is this seat's named result, never an error that escapes the rig's launch.
      try {
        const catalog = writeSeatSkillCatalog(seatSkills);
        if (catalog.kept) keptSkillWarnings.push(seatCatalogKeptNote(catalog));
        // A file the scan can't index is named here, for a launch that ends before startup's own catalog write. When
        // that write runs, its notes replace these (#4475 r2), so each file is named once.
        earlyRejections.push(...seatSkillRejectionNotes(catalog));
      } catch (error) {
        keptSkillWarnings.push(`seat_catalog_not_written: ${seatSkills.catalogPath}: ${(error as Error).message}`);
      }
    }
    if (
      configResult.config.skillLoadout
      && this.deps.skillReconciler
      && (configResult.config.runtime === "claude-code" || configResult.config.runtime === "codex" || configResult.config.runtime === "omp-tui")
    ) {
      const reconcile = (selected: SkillLoadout) => this.deps.skillReconciler!({
        loadout: selected,
        runtime: configResult.config.runtime as SkillRuntime,
        cwd: configResult.config.cwd,
        apply: true,
        topologyOwner: canonicalSessionName,
        ...(seatSkills ? { location: seatSkillLocation(seatSkills, seatRuntime) } : {}),
      });
      const loadout = configResult.config.skillLoadout;
      // An app's skills on this seat (the app skills contract) come from the app as it is now, before the seat's own reconcile carries
      // them forward as recorded: an app updated or removed while nothing refreshed it (the daemon was down) starts the seat with the
      // current skill, or none.
      if (seatSkills && this.deps.appSkills) {
        keptSkillWarnings.push(...reconcileAppOwnersAtLaunch(loadout, seatSkills.manifestPath, configResult.config.runtime as SkillRuntime, configResult.config.cwd,
          seatSkillLocation(seatSkills, seatRuntime), this.deps.appSkills, appAssignedTo(this.db, input.rigId, input.qualifiedId)));
      }
      let projection = reconcile(loadout);
      // Plugin skills never stop a seat that launched before them: if they cannot be
      // projected, the seat starts with the rest of its loadout and says why.
      if (!projection.ok && loadout.entries.some((entry) => entry.pluginId)) {
        const withoutPlugins = reconcile({ ...loadout, entries: loadout.entries.filter((entry) => !entry.pluginId) });
        if (withoutPlugins.ok) {
          keptSkillWarnings.push(`plugin_skills_not_projected: ${projection.errors.map((error) => `${error.code}: ${error.message}`).join("; ")}`);
          projection = withoutPlugins;
        }
      }
      // A seat whose storage a link refuses starts without its seat skills, and says what it lost: nothing is written
      // through the link and nothing falls back into the project. Any other reconciliation error still fails the seat.
      const refusedOnly = !projection.ok && projection.errors.every((error) => error.code === "seat_storage_refused");
      if (refusedOnly) {
        keptSkillWarnings.push(`seat_skills_not_delivered: ${loadout.entries.map((entry) => entry.id).join(", ")}: ${projection.errors.map((error) => `${error.code}: ${error.message}`).join("; ")}; the seat starts without these selected skills`);
      } else if (!projection.ok) {
        return {
          status: "failed",
          error: projection.errors.map((error) => `${error.code}: ${error.message}`).join("; "),
          sessionName: canonicalSessionName,
        };
      }
      // OPR.0.7.0.13: copies this seat's earlier launches put in the project. They go only when the project's own
      // loadout record names this seat as their sole owner and they are unchanged (the reconciler's own rule for a
      // deselected skill); a skill the person installed for the project stays selected. While another seat still
      // shares those copies, nothing is removed and the note says why.
      if (seatSkills && seatRuntime === "claude-code" && projection.ok) {
        keptSkillWarnings.push(...migrateLegacyProjectSkills({ reconcile: this.deps.skillReconciler!, loadout, cwd: configResult.config.cwd, owner: canonicalSessionName }));
      }
      loadoutReceipts = projection.ok ? projection.receipts.length : 0;
      for (const receipt of projection.ok ? projection.receipts.filter(isKeptPluginSkill) : []) {
        keptSkillWarnings.push(`plugin_skill_kept: ${receipt.id}: ${receipt.detail.slice("kept: ".length)} (${receipt.target})`);
      }
    }
    // Forward per-seat silenceWindowSeconds from the resolved profile.
    // Currently inert: the live SeatActivityService poller uses the
    // global 3s default. Retained for a future per-seat-poller decision.
    // #3253: the terminal reads a seat's process limits as it creates the pane, so the authored value is written
    // before this launch (unlike launch_wrapper, read later at the harness command); `{}` clears; absent keeps.
    if (input.member.processLimits !== undefined) {
      this.deps.rigRepo.setNodeProcessLimits(input.nodeId, effectiveProcessLimits(input.member.processLimits) ?? null);
    }
    // #3416 (3): the launch reads the throttle, so the authored value is written first; 0 clears; absent keeps.
    if (input.member.statuslineThrottle !== undefined) {
      this.deps.rigRepo.setNodeStatuslineThrottle(input.nodeId, input.member.statuslineThrottle || null);
    }
    // #3395: the pool block is stored where re-applied settings are; `{}` clears it, a block that can't be used is kept
    // as authored (it holds that pool), and an absent key leaves it unchanged.
    const pool = memberPoolBlock(input.member);
    if (pool !== undefined) this.deps.rigRepo.setNodePool(input.nodeId, pool);
    const launchResult = await this.deps.nodeLauncher.launchNode(input.rigId, input.qualifiedId, {
      sessionName: canonicalSessionName,
      ...(input.createCwd ? { createCwd: true } : {}),
      ...(input.launchCwd ? { cwd: input.launchCwd } : {}),
      silenceWindowSeconds: configResult.config.activity?.silenceWindowSeconds,
      env: input.envOverride,
      pluginPaths: selectedPluginPaths(configResult.config.selectedResources),
      ...(input.processLimitsMode ? { processLimitsMode: input.processLimitsMode } : {}),
      ...(input.onSessionRegistered ? { onSessionRegistered: input.onSessionRegistered } : {}),
      ...(input.keepPane ? { keepPane: input.keepPane, ...(input.sessionName ? { keepsBoundSessionName: true } : {}) } : {}),
    });
    if (!launchResult.ok) {
      // #3253: a refusal for the seat's limit says whether a retry may pass and why, also past this launcher.
      return { status: "failed", code: launchResult.code, error: launchResult.message,
        ...(launchResult.retryable !== undefined ? { retryable: launchResult.retryable } : {}),
        ...(launchResult.processLimits ? { processLimits: launchResult.processLimits } : {}),
        // #3870: a kept-pane takeover's failed session update, when its shell then couldn't start.
        ...(launchResult.warnings?.length ? { warnings: launchResult.warnings } : {}) };
    }
    // #3253: a recovery that went on without the limit says so in the result, whatever happens after the terminal.
    const limitsNotice = launchResult.processLimits ? { processLimits: launchResult.processLimits } : {};

    try {
      this.db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?")
        .run(configResult.config.restorePolicy, launchResult.session.id);
    } catch { /* best-effort */ }

    const adapter = this.deps.adapters[input.member.runtime];
    if (!adapter) {
      return { status: "failed", error: `No adapter for runtime "${input.member.runtime}"`, sessionName: canonicalSessionName, ...limitsNotice, warnings: launchResult.warnings };
    }

    // P20 — the projection manifest: consulted so a divergent target is
    // discriminated operator-modified (protect) vs stale-projection (safe
    // overwrite). REAL store-backed lookup on this.db (never a mock/null — the
    // uninjected-service dead-invalidator class the P17 comment below records).
    const projectionManifest = new ProjectionManifestStore(this.db);
    const claudeSeatPlugin = input.member.runtime === "claude-code" ? seatSkillPluginDirForNode(this.db, input.nodeId) : undefined;
    const claudeSeatSkillsRoot = claudeSeatPlugin ? nodePath.join(claudeSeatPlugin, "skills") : undefined;
    const codexSeatSkillsRoot = input.member.runtime === "codex" ? seatSkillPathsForNode(this.db, input.nodeId)?.skillsRoot : undefined;
    // Where a link refused this seat's storage, its skills are planned (and refused) there, not in the project.
    const refusedSeatSkillsRoot = claudeSeatSkillsRoot || codexSeatSkillsRoot ? undefined : refusedSeatSkillsRootForNode(this.db, input.nodeId)?.skillsRoot;
    const claudeSkillTargetRoot = input.member.runtime === "claude-code" ? claudeSeatSkillsRoot ?? refusedSeatSkillsRoot : undefined;
    const codexSkillTargetRoot = input.member.runtime === "codex" ? codexSeatSkillsRoot ?? refusedSeatSkillsRoot : undefined;
    // #4547: a Claude seat's destination is resolved once here, from the rig's spec, and the same file goes to the conflict
    // check below and to startNode's delivery.
    const claudeManagedBlock = input.member.runtime === "claude-code" ? refreshRigClaudeManagedBlockFile(this.deps.rigRepo, input.rigId) : undefined;
    if (claudeManagedBlock?.warning) (launchResult.warnings ??= []).push(`${canonicalSessionName}: ${claudeManagedBlock.warning}`);
    const claudeManagedBlockFile = claudeManagedBlock?.file;
    let planResult: ReturnType<typeof planProjection>;
    try {
      planResult = planProjection({
        config: configResult.config,
        collisions: resolveResult.collisions,
        fsOps: this.deps.fsOps,
        // P17 (finding A2): the conflict detector's resolver, UNINJECTED since the
        // 4.8 restack dropped the warnings-site threading — without it every entry
        // classified safe_projection and divergent targets overwrote silently.
        // #25: a Claude seat's guidance conflict target is the destination resolved above, the
        // same file startNode binds for the write. An adapter that writes skills
        // outside the project tree (OMP's seat agent dir) names its own skill target.
        resolveTargetPath: (category, effectiveId, cwd, sourcePath) =>
          input.member.runtime === "codex" && category === "skill"
            ? nodePath.join(resourceDirectoryPath(codexSkillTargetRoot ?? nodePath.join(cwd, ".agents", "skills"), effectiveId), "SKILL.md")
            // OPR.0.7.0.13: a Claude seat's skills are written to its own storage, so an edit there is what to protect.
            : input.member.runtime === "claude-code" && category === "skill" && claudeSkillTargetRoot
              ? nodePath.join(resourceDirectoryPath(claudeSkillTargetRoot, effectiveId), "SKILL.md")
            : category === "skill" && adapter.skillTargetPath
              ? adapter.skillTargetPath(launchResult.binding.tmuxSession, effectiveId)
              : claudeConflictTargetPath(
                category, effectiveId, cwd, sourcePath,
                claudeManagedBlockFile,
              ),
        lastHashLookup: (targetPath) => projectionManifest.lastHash(targetPath),
      });
    } catch (error) {
      // The seat is already running. A seat skill target this member can't resolve (a regular file in its place, or two
      // spellings of its name) throws while planning: report it as the member's failure, never as a lost result.
      return { status: "failed", error: error instanceof Error ? error.message : String(error), sessionName: canonicalSessionName, ...limitsNotice, warnings: launchResult.warnings };
    }
    if (!planResult.ok) {
      return { status: "failed", error: planResult.errors.join("; "), sessionName: canonicalSessionName, ...limitsNotice, warnings: launchResult.warnings };
    }
    // P17: a divergent target is never SILENT again — each conflict rides the
    // instantiate warnings surface with the file, reason, and consequence.
    (launchResult.warnings ??= []).push(
      ...[...(configResult.config.skillWarnings ?? []), ...keptSkillWarnings, ...earlyRejections].map(warning => `${canonicalSessionName}: ${warning}`),
      ...projectionConflictWarnings(planResult.plan),
      ...(planResult.plan.runtimeWarnings ?? []),
    );

    // Codex project() writes plan entries before startup-file delivery. Protect
    // edited skills there too; filtering only startup files is insufficient.
    if (input.member.runtime === "codex" && !input.force) {
      planResult.plan.entries = planResult.plan.entries.filter(
        entry => entry.category !== "skill" || entry.classification !== "operator_conflict",
      );
    }

    const resolvedFiles = this.buildResolvedStartupFiles(
      resolveResult.resolved.spec,
      specStartupRoot(resolveResult.resolved),
      resolveResult.resolved.spec.profiles[input.member.profile],
      rigLayers,
      input.rigRoot,
      input.pod,
      input.member,
    );
    const managedDedupedFiles = this.dedupeProjectedManagedStartupFiles(planResult.plan, resolvedFiles);
    // P20 atom-4 PROTECT: hold back operator-edited skill targets (operator_conflict)
    // so the adapter never overwrites an operator's edit unless an internal caller sets
    // input.force. The warning names the source-edit/move-aside remedies available to users.
    const protectedFiltered = filterProtectedProjections(
      managedDedupedFiles,
      planResult.plan,
      { force: input.force },
    ).delivered;
    // OPR.0.7.0.13 (Codex C2): the seat's own catalog, through its per-seat startup text (the route role material takes,
    // never the shared AGENTS.md). Fresh starts and fresh-primed restores send it; native resume and in-place restart
    // replay nothing. The startup orchestrator rebuilds the file after this launch's projection.
    // OPR.0.7.0.13: the compatibility limit, named rather than silent, whichever writer puts a skill in a Claude seat's
    // storage (its loadout, a profile skill, a startup skill file). Nothing falls back to the project.
    // #3245: with launch.claude_sideload off the skills don't go through that variable (the start sends their catalog).
    const versionNote = claudeSeatSkillsRoot && launchResult.claudeSideload
      ? claudeSeatSkillsNote({ loadoutReceipts, planEntries: planResult.plan.entries, startupFiles: protectedFiltered }) : undefined;
    if (versionNote) (launchResult.warnings ??= []).push(`${canonicalSessionName}: ${versionNote}`);
    // OPR.0.7.0.13 (router, R1.1): the one-line seat-skills bootstrap is part of a seat's saved startup files whenever it
    // has its own skill storage. Each start decides from the person's saved answer whether to deliver it (startup
    // orchestrator), so a later yes or no applies to restores too; a Codex seat's startup catalog below is unchanged.
    const bootstrapLine = seatSkills && (codexSeatSkillsRoot || claudeSeatSkillsRoot) ? [seatSkillsPointerStartupFile()] : [];
    const dedupedResolvedFiles = codexSeatSkillsRoot && seatSkills
      ? [...protectedFiltered, ...bootstrapLine, {
        path: "openrig-seat-skills.md", absolutePath: seatSkills.catalogPath, ownerRoot: seatSkills.root,
        deliveryHint: "send_text" as const, required: false, appliesOn: ["fresh_start", "restore"] as ("fresh_start" | "restore")[],
      }]
      : [...protectedFiltered, ...bootstrapLine];

    // An agent image starts through the same native fork (see the session_source dispatch below).
    const startsAsClaudeFork = input.member.runtime === "claude-code"
      && (input.member.sessionSource?.mode === "fork" || input.member.sessionSource?.mode === "agent_image");
    const binding: NodeBinding = {
      id: launchResult.binding.id,
      nodeId: input.nodeId,
      tmuxSession: launchResult.binding.tmuxSession,
      tmuxWindow: null,
      // The run-grant launch owners need this anchor, and so does a Claude fork: its parent's history can scroll Claude's
      // header off the screen, and then only the process in this pane proves it's ready. Others keep their session target.
      tmuxPane: startsAsClaudeFork || input.member.runtime === "pi" || input.member.runtime === "omp" || input.member.runtime === "omp-tui" || isCommunityHarnessRuntime(input.member.runtime) ? launchResult.binding.tmuxPane : null,
      cmuxWorkspace: null,
      cmuxSurface: null,
      updatedAt: "",
      cwd: configResult.config.cwd,
      model: configResult.config.model,
      // The seat's saved effort choice wins over the authored value just written by
      // updateNodeResolvedConfig; a seat without one launches with exactly that authored value.
      effort: (readSeatEffort(this.deps.rigRepo.db, input.nodeId) ?? { effective: configResult.config.effort ?? null }).effective ?? undefined,
      advisor: configResult.config.advisor,
      // The seat's live record: the spec wrote it at creation, and a setter may have changed it since.
      codexConfigProfile: this.liveCodexProfile(input.nodeId, input.member.codexConfigProfile),
      // OPR.0.4.8.3 Seam B: resolved launch posture (member > rig > persisted > FLOOR)
      // binds per-seat explicitly; adapters thread it into the yolo-mode helpers.
      launchPosture,
    };

    // session_source dispatch: fork (native runtime fork) vs rebuild (artifact-
    // injected fresh launch) vs agent_image (PL-016 Item 4: dispatch through
    // fork using the image's resume token). Mutually exclusive on a member.
    let forkSourceOpt: { forkSource: { kind: "native_id" | "artifact_path" | "name" | "last"; value?: string } } | undefined;
    let rebuildArtifactsOpt: { rebuildArtifacts: import("./runtime-adapter.js").ResolvedStartupFile[] } | undefined;
    // Stash the consumed image id + library handle so the post-launch block
    // can bump fork_count only on startupResult.ok===true (lastUsedAt
    // already bumped optimistically in the dispatch branch).
    let consumedAgentImageId: string | undefined;
    let consumedAgentImageLibrary: import("./agent-images/agent-image-library-service.js").AgentImageLibraryService | undefined;
    if (input.member.sessionSource?.mode === "fork") {
      const ref = input.member.sessionSource.ref;
      forkSourceOpt = {
        forkSource: {
          kind: ref.kind,
          ...(ref.value !== undefined ? { value: ref.value } : {}),
        },
      };
    } else if (input.member.sessionSource?.mode === "rebuild") {
      const { resolveRebuildArtifacts } = await import("./session-source-rebuild-resolver.js");
      const resolved = resolveRebuildArtifacts(input.member.sessionSource);
      if (!resolved.ok) {
        return { status: "failed", error: resolved.error, sessionName: canonicalSessionName, ...limitsNotice };
      }
      rebuildArtifactsOpt = { rebuildArtifacts: resolved.files };
    } else if (input.member.sessionSource?.mode === "agent_image") {
      // PL-016 Item 4: agent_image → resolve via library + dispatch
      // through the native-fork code path so nativeResumeProbe
      // semantics are preserved
      // (docs/as-built/architecture/adapters-and-runtimes.md § Resume honesty).
      const library = this.deps.agentImageLibrary;
      if (!library) {
        return {
          status: "failed",
          error: `session_source: mode: agent_image requires the daemon AgentImageLibraryService to be wired; restart the daemon or check ~/.openrig/agent-images/ exists.`,
          sessionName: canonicalSessionName, ...limitsNotice,
        };
      }
      const ref = input.member.sessionSource.ref;
      const version = ref.version ?? "1";
      const image = library.getByNameVersion(ref.value, version);
      if (!image) {
        return {
          status: "failed",
          error: `Agent image '${ref.value}' v${version} not found in library. Run 'rig agent-image list' to see what's installed.`,
          sessionName: canonicalSessionName, ...limitsNotice,
        };
      }
      if (image.runtime !== input.member.runtime) {
        return {
          status: "failed",
          error: `Agent image '${ref.value}' v${version} runtime '${image.runtime}' does not match member '${input.member.id}' runtime '${input.member.runtime}'.`,
          sessionName: canonicalSessionName, ...limitsNotice,
        };
      }
      forkSourceOpt = {
        forkSource: { kind: "native_id", value: image.sourceResumeToken },
      };
      // Pre-launch bump of lastUsedAt only — records the operator's
      // INTENT to consume the image. forkCount increments later, gated
      // on startupResult.ok===true (see post-startNode block below).
      // Best-effort: stat-write failures don't abort launch.
      try {
        library.recordConsumption(image.id, { incrementForkCount: false });
      } catch (err) {
        console.warn(`[openrig] agent-image stats update failed for ${image.id}: ${(err as Error).message}`);
      }
      // Stash the consumed image for the post-launch fork-count bump.
      consumedAgentImageId = image.id;
      consumedAgentImageLibrary = library;
    }

    // Agent Starter resolver dispatch (Agent Starter v1 vertical M2). When
    // `member.starterRef` is set, resolve the named registry entry into a
    // `ResolvedStartupFile[]` that prepends ahead of the member's per-agent
    // and per-pod startup files (the new STARTER layer at the front of the
    // layer chain). The resolver THROWS on a failed credential scan, missing
    // registry entry, or malformed YAML; on any throw we abort the launch
    // BEFORE `startNode` runs (no STARTER layer added; no adapter
    // `deliverStartup` called) — load-bearing credential-safety contract.
    let starterArtifacts: import("./runtime-adapter.js").ResolvedStartupFile[] | undefined;
    if (input.member.starterRef) {
      try {
        starterArtifacts = await this.starterStartupFiles(input.member.starterRef);
      } catch (err) {
        return {
          status: "failed",
          error: `Agent Starter resolver failed: ${(err as Error).message}`,
          sessionName: canonicalSessionName, ...limitsNotice,
          warnings: launchResult.warnings,
        };
      }
    }

    // STARTER layer (artifact-seeded fresh-launch context; precedes per-agent
    // and per-pod layers). Prepended to dedupedResolvedFiles so the existing
    // `startupOrchestrator.startNode` consumes the combined chain via the
    // existing `resolvedStartupFiles` input — NO new orchestrator branch.
    const finalResolvedStartupFiles = starterArtifacts
      ? [...starterArtifacts, ...dedupedResolvedFiles]
      : dedupedResolvedFiles;

    // Apply the authored selection only after accepting the launch and resolving its startup sources.
    // An already-bound seat, failed tmux launch or unresolved source must keep the previous choice.
    if (input.member.runtime === "claude-code") this.deps.rigRepo.setNodeClaudeMcp(input.nodeId, input.member.claudeMcp ?? null);
    // #3871: startNode's harness launch reads this, so it is written here, before it. As with claude_mcp, a spec that
    // leaves the key out clears it, and the launch then sends nothing.
    if (input.member.runtime === "claude-code") {
      this.deps.rigRepo.setNodeClaudeRemoteControl(input.nodeId, input.member.claudeRemoteControl ?? null);
    }
    if (isLaunchWrapperRuntime(input.member.runtime) && input.member.launchWrapper !== undefined) {
      this.deps.rigRepo.setNodeLaunchWrapper(
        input.nodeId,
        input.member.launchWrapper.length > 0 ? input.member.launchWrapper : null,
      );
    }

    const startupResult = await this.deps.startupOrchestrator.startNode({
      rigId: input.rigId,
      nodeId: input.nodeId,
      sessionId: launchResult.session.id,
      binding: claudeManagedBlockFile ? { ...binding, claudeManagedBlockFile } : binding,
      claudeSideload: launchResult.claudeSideload,
      adapter,
      plan: planResult.plan,
      resolvedStartupFiles: finalResolvedStartupFiles,
      startupActions: [
        ...configResult.config.startup.actions,
        buildSessionIdentityAction({
          rigName: input.rigSpec.name,
          pod: input.pod,
          member: input.member,
          runtime: input.member.runtime,
          sessionName: canonicalSessionName,
          resolvedSpecName: configResult.config.resolvedSpecName,
        }),
      ],
      isRestore: false,
      ...(forkSourceOpt ?? {}),
      ...(rebuildArtifactsOpt ?? {}),
      ...(input.beforeNativeDispatch ? { beforeNativeLaunch: input.beforeNativeDispatch } : {}),
    });
    // #4475 r2: the early catalog scan's rejection notes stand only when startup's own final scan didn't run (an early
    // startup failure). When it ran, its notes name each file once, so the early ones go.
    if (startupResult.seatCatalogScanned && earlyRejections.length && launchResult.warnings) {
      const early = new Set(earlyRejections.map((warning) => `${canonicalSessionName}: ${warning}`));
      launchResult.warnings = launchResult.warnings.filter((warning) => !early.has(warning));
    }
    // #4475: said to the caller too, so a restore's delegated fresh launch drops its own early notes on the same rule.
    const scanned = startupResult.seatCatalogScanned ? { seatCatalogScanned: true as const } : {};
    const denied = startupResult.claudeDeniedMcpServersLaunched !== undefined
      ? { claudeDeniedMcpServersLaunched: startupResult.claudeDeniedMcpServersLaunched } : {};

    // Bump fork_count only on launch success. lastUsedAt already
    // updated optimistically in the agent_image dispatch branch above.
    if (startupResult.ok && consumedAgentImageId && consumedAgentImageLibrary) {
      try {
        consumedAgentImageLibrary.recordConsumption(consumedAgentImageId, { incrementForkCount: true });
      } catch (err) {
        console.warn(`[openrig] agent-image fork_count bump failed for ${consumedAgentImageId}: ${(err as Error).message}`);
      }
    }

    // A start held at a trust dialog or another attention state leaves a live session that is cleared later, so it is armed
    // as a ready start is. A failed start is not.
    if ((startupResult.ok || startupResult.startupStatus === "attention_required") && this.deps.continuityPolicyMaterializer) {
      try {
        this.deps.continuityPolicyMaterializer.arm({
          compactionStrategy: configResult.config.compactionStrategy as CompactionStrategy,
          mechanic: configResult.config.mechanic,
          runtime: input.member.runtime,
          targetSession: canonicalSessionName,
          sessionId: launchResult.session.id,
        });
      } catch (err) {
        (launchResult.warnings ??= []).push(
          `continuity policy was not armed for ${canonicalSessionName}: ${(err as Error).message}`,
        );
      }
    }
    if ((startupResult.ok || startupResult.startupStatus === "attention_required") && this.deps.declaredWatchdogs) {
      const declared = this.deps.declaredWatchdogs.armForNode(input.rigId, input.nodeId);
      if (declared.length > 0) (launchResult.warnings ??= []).push(...declared);
    }

    // OPR.0.3.2.CT — preserve the attention_required distinction so
    // the instantiator can leave a recoverable rig + sessions instead
    // of zero-collapsing. The session row's startup_status was already
    // persisted by startupOrchestrator.fail() (see startup-orchestrator.ts
    // lines 223-225, 241-243).
    if (startupResult.ok) {
      return {
        status: "launched",
        sessionName: canonicalSessionName, ...limitsNotice, ...scanned, ...denied,
        warnings: startupResult.warnings?.length ? [...(launchResult.warnings ?? []), ...startupResult.warnings] : launchResult.warnings,
      };
    }
    return {
      status: startupResult.startupStatus === "attention_required" ? "attention_required" : "failed",
      error: startupResult.errors.join("; "),
      evidence: startupResult.evidence,
      sessionName: canonicalSessionName, ...limitsNotice, ...scanned, ...denied,
      warnings: startupResult.warnings?.length ? [...(launchResult.warnings ?? []), ...startupResult.warnings] : launchResult.warnings,
    };
  }

  private async launchExistingTerminalMember(input: {
    rigId: string;
    rigSpec: PodRigSpec;
    rigRoot: string;
    pod: RigSpecPod;
    member: RigSpecPodMember;
    qualifiedId: string;
    nodeId: string;
    cwdOverride?: string;
    envOverride?: SeatEnv;
    processLimitsMode?: ProcessLimitsMode;
    createCwd?: boolean;
    launchCwd?: string;
    onSessionRegistered?: (sessionId: string) => void;
    /** Restore keeps its existing terminal and scrollback during the fresh harness launch. */
    keepPane?: string;
    /** The selected retained terminal name, paired with keepPane. */
    sessionName?: string;
  }): Promise<{ status: "launched" | "failed"; code?: string; error?: string; sessionName?: string; warnings?: string[];
    retryable?: boolean; processLimits?: LaunchLimits }> {
    const guard = this.deps.tmuxAdapter?.deliveryGuard;
    if (guard && !guard.ownsLifecycle(input.nodeId)) {
      return guard.lifecycle([input.nodeId], () => this.launchExistingTerminalMember(input));
    }
    try { this.deps.nodeLauncher.finishPendingSeatRename(input.nodeId); }
    catch (error) { return { status: "failed", code: "seat_path_move_pending", error: `Seat path move is unfinished; nothing launched: ${String(error)}` }; }
    const terminalRigLayers = this.rigStartupLayers(input.rigSpec, input.rigRoot, input.rigId);
    const startup = resolveStartup({ specStartup: { files: [], actions: [] }, profileStartup: undefined,
      rigCultureFile: terminalRigLayers.cultureFile, rigStartup: terminalRigLayers.startup,
      podStartup: input.pod.startup, memberStartup: input.member.startup, operatorStartup: undefined });
    const effectiveCwd = resolveLaunchCwd(input.member.cwd, input.rigRoot, input.cwdOverride);
    const terminalPolicyAttachment = this.resolveMemberPolicyAttachment(input.member.permissionPolicy, input.rigSpec.permissionPolicy, input.rigRoot);
    if (terminalPolicyAttachment) this.persistNodePolicyProvenance(input.nodeId, terminalPolicyAttachment);
    const terminalLaunchPosture = terminalPolicyAttachment?.launchPosture
      ?? this.deps.rigRepo.getNodePolicyProvenance(input.nodeId)?.launchPosture
      ?? this.deps.rigRepo.getRigPolicyProvenance(input.rigId)?.launchPosture
      ?? "floor"; // R2 terminal: absence = the locked floor, explicitly
    const sessionNameErrors = validateSessionComponents(input.pod.id, input.member.id, input.rigSpec.name);
    if (sessionNameErrors.length > 0) {
      return { status: "failed", error: sessionNameErrors.join("; ") };
    }

    // A retained pane keeps the name selected by restore, including an adopted name.
    const canonicalSessionName = input.keepPane && input.sessionName
      ? input.sessionName : deriveCanonicalSessionName(input.pod.id, input.member.id, input.rigSpec.name);
    // #3253: the terminal reads a seat's process limits as it creates the pane, so the authored value is written
    // before this launch (unlike launch_wrapper, read later at the harness command); `{}` clears; absent keeps.
    if (input.member.processLimits !== undefined) {
      this.deps.rigRepo.setNodeProcessLimits(input.nodeId, effectiveProcessLimits(input.member.processLimits) ?? null);
    }
    // #3416 (3): the launch reads the throttle, so the authored value is written first; 0 clears; absent keeps.
    if (input.member.statuslineThrottle !== undefined) {
      this.deps.rigRepo.setNodeStatuslineThrottle(input.nodeId, input.member.statuslineThrottle || null);
    }
    // #3395: the pool block is stored where re-applied settings are; `{}` clears it, a block that can't be used is kept
    // as authored (it holds that pool), and an absent key leaves it unchanged.
    const pool = memberPoolBlock(input.member);
    if (pool !== undefined) this.deps.rigRepo.setNodePool(input.nodeId, pool);
    const launchResult = await this.deps.nodeLauncher.launchNode(input.rigId, input.qualifiedId, { sessionName: canonicalSessionName, ...(input.createCwd ? { createCwd: true } : {}),
      ...(input.launchCwd ? { cwd: input.launchCwd } : {}), env: input.envOverride,
      ...(input.processLimitsMode ? { processLimitsMode: input.processLimitsMode } : {}),
      ...(input.onSessionRegistered ? { onSessionRegistered: input.onSessionRegistered } : {}),
      ...(input.keepPane ? { keepPane: input.keepPane, ...(input.sessionName ? { keepsBoundSessionName: true } : {}) } : {}) });
    if (!launchResult.ok) {
      // #3253: a refusal for the seat's limit says whether a retry may pass and why, also past this launcher.
      return { status: "failed", code: launchResult.code, error: launchResult.message,
        ...(launchResult.retryable !== undefined ? { retryable: launchResult.retryable } : {}),
        ...(launchResult.processLimits ? { processLimits: launchResult.processLimits } : {}),
        // #3870: a kept-pane takeover's failed session update, when its shell then couldn't start.
        ...(launchResult.warnings?.length ? { warnings: launchResult.warnings } : {}) };
    }
    const limitsNotice = launchResult.processLimits ? { processLimits: launchResult.processLimits } : {};

    try {
      this.db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = ?")
        .run("checkpoint_only", input.nodeId);
    } catch { /* best-effort */ }
    // #2940: a terminal's keep_alive is its member's own (it has no agent spec).
    try { this.deps.rigRepo.setNodeKeepAlive(input.nodeId, input.member.keepAlive === true); } catch { /* best-effort */ }

    try {
      this.db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?")
        .run("checkpoint_only", launchResult.session.id);
    } catch { /* best-effort */ }

    const resolvedFiles = this.buildTerminalResolvedStartupFiles(terminalRigLayers, input.rigRoot, input.pod, input.member);
    const binding: NodeBinding = {
      id: launchResult.binding.id,
      nodeId: input.nodeId,
      tmuxSession: launchResult.binding.tmuxSession,
      tmuxWindow: null,
      tmuxPane: null,
      cmuxWorkspace: null,
      cmuxSurface: null,
      updatedAt: "",
      cwd: effectiveCwd,
      // Seam B: a terminal seat has no harness posture flag, but the resolved/persisted
      // posture (floor when absent) still binds for provenance-consuming consumers.
      launchPosture: terminalLaunchPosture,
    };
    const adapter = this.deps.adapters["terminal"];
    if (!adapter) {
      return { status: "failed", error: 'No adapter for runtime "terminal"', sessionName: canonicalSessionName, ...limitsNotice, warnings: launchResult.warnings };
    }

    const emptyPlan = {
      entries: [],
      diagnostics: [],
      conflicts: [],
      noOps: [],
      runtime: "terminal",
      cwd: effectiveCwd,
    };

    const startupResult = await this.deps.startupOrchestrator.startNode({
      rigId: input.rigId,
      nodeId: input.nodeId,
      sessionId: launchResult.session.id,
      binding,
      claudeSideload: launchResult.claudeSideload,
      adapter,
      plan: emptyPlan as any,
      resolvedStartupFiles: resolvedFiles,
      startupActions: startup.actions,
      isRestore: false,
    });
    if (startupResult.ok && this.deps.declaredWatchdogs) {
      const declared = this.deps.declaredWatchdogs.armForNode(input.rigId, input.nodeId);
      if (declared.length > 0) (launchResult.warnings ??= []).push(...declared);
    }

    return {
      status: startupResult.ok ? "launched" : "failed",
      error: startupResult.ok ? undefined : startupResult.errors.join("; "),
      sessionName: canonicalSessionName, ...limitsNotice,
      warnings: startupResult.warnings?.length ? [...(launchResult.warnings ?? []), ...startupResult.warnings] : launchResult.warnings,
    };
  }

  /** A node's current Codex profile, cleared included; the member's authored value only when no row is readable. */
  private liveCodexProfile(nodeId: string, authored: string | undefined): string | undefined {
    try {
      const row = this.db.prepare("SELECT codex_config_profile FROM nodes WHERE id = ?").get(nodeId) as { codex_config_profile: string | null } | undefined;
      return row ? row.codex_config_profile ?? undefined : authored;
    } catch { return authored; }
  }

  private updateNodeResolvedConfig(
    nodeId: string,
    config: {
      restorePolicy: string;
      keepAlive?: boolean;
      resolvedSpecName: string;
      resolvedSpecVersion: string;
      resolvedSpecHash: string;
      agentSummary: string | null;
      effort?: string;
      advisor?: string;
    },
  ): void {
    try {
      this.db.prepare(
        `UPDATE nodes
         SET restore_policy = ?,
             resolved_spec_name = ?,
             resolved_spec_version = ?,
             resolved_spec_hash = ?
         WHERE id = ?`
      ).run(
        config.restorePolicy,
        config.resolvedSpecName,
        config.resolvedSpecVersion,
        config.resolvedSpecHash,
        nodeId,
      );
      // Always write the resolved effort — present value sets it, absent value
      // clears a previously-stored effort so spec changes take effect on next launch.
      // OPR.0.7.0.7: a seat's saved effort choice is a separate value; whether a refresh keeps
      // it is the founder's open precedence decision, asked of the one seam.
      const before = readSeatEffort(this.deps.rigRepo.db, nodeId);
      if (before?.choice && effortPrecedence.specRefreshChoice({
        choice: before.choice, authoredBefore: before.authored, authoredAfter: config.effort?.trim() || null,
      }) === "clear") {
        this.deps.rigRepo.setNodeEffortChoice(nodeId, null);
      }
      if (config.effort) {
        this.deps.rigRepo.setNodeEffort(nodeId, config.effort);
      } else {
        this.deps.rigRepo.clearNodeEffort(nodeId);
      }
      // Removing Advisor from the resolved spec must also remove its persisted launch flag.
      this.deps.rigRepo.setNodeAdvisor(nodeId, config.advisor ?? null);
    } catch {
      /* best-effort */
    }
    // #2940: the resolved keep_alive, written apart so an error above doesn't skip it.
    try { this.deps.rigRepo.setNodeKeepAlive(nodeId, config.keepAlive === true); } catch { /* best-effort */ }
    // What the agent is for follows the spec this launch resolved: a changed summary replaces the stored one, and a
    // summary the spec and profile no longer declare is cleared, so an old one never survives a changed spec.
    try { this.deps.rigRepo.setNodeAgentSummary(nodeId, config.agentSummary); } catch { /* best-effort */ }
  }

  private buildTerminalResolvedStartupFiles(
    rigLayers: RigStartupLayers,
    rigRoot: string,
    pod: RigSpecPod,
    member: RigSpecPodMember,
  ): ResolvedStartupFile[] {
    const files: ResolvedStartupFile[] = [];

    // Skip layers 1-2 (agent base, profile) — terminal nodes have no agent spec
    // Layer 3: OpenRig culture floor, then the rig-specific overlay.
    files.push(defaultCultureStartupFile());
    if (rigLayers.cultureFile) {
      files.push({
        path: rigLayers.cultureFile,
        absolutePath: nodePath.resolve(rigLayers.root, rigLayers.cultureFile),
        ownerRoot: rigLayers.root,
        deliveryHint: "auto",
        required: true,
        appliesOn: ["fresh_start", "restore"],
      });
    }
    // Layer 4: Rig startup
    if (rigLayers.startup) {
      for (const f of rigLayers.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(rigLayers.root, f.path), ownerRoot: rigLayers.root });
      }
    }
    // Layer 5: Pod startup
    files.push(...this.podStartupResolvedFiles(pod, rigLayers, rigRoot));
    // Layer 6: Member startup
    if (member.startup) {
      for (const f of member.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(rigRoot, f.path), ownerRoot: rigRoot });
      }
    }

    return this.resolveAutoHints(files);
  }

  private buildResolvedStartupFiles(
    agentSpec: { startup: { files: StartupFile[] } },
    agentSourcePath: string,
    profile: { startup?: { files: StartupFile[] } } | undefined,
    rigLayers: RigStartupLayers,
    rigRoot: string,
    pod: RigSpecPod,
    member: RigSpecPodMember,
    opts: { keepUnreadableAuto?: boolean } = {},
  ): ResolvedStartupFile[] {
    const files: ResolvedStartupFile[] = [];
    // nodePath imported at top level (ESM)

    // 1. Agent base startup
    for (const f of agentSpec.startup.files) {
      files.push({ ...f, absolutePath: nodePath.resolve(agentSourcePath, f.path), ownerRoot: agentSourcePath });
    }
    // 2. Profile startup
    if (profile?.startup) {
      for (const f of profile.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(agentSourcePath, f.path), ownerRoot: agentSourcePath });
      }
    }
    // 3. OpenRig culture floor, then the rig-specific overlay.
    files.push(defaultCultureStartupFile());
    if (rigLayers.cultureFile) {
      files.push({
        path: rigLayers.cultureFile,
        absolutePath: nodePath.resolve(rigLayers.root, rigLayers.cultureFile),
        ownerRoot: rigLayers.root,
        deliveryHint: "auto",
        required: true,
        appliesOn: ["fresh_start", "restore"],
      });
    }
    // 4. Rig startup
    if (rigLayers.startup) {
      for (const f of rigLayers.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(rigLayers.root, f.path), ownerRoot: rigLayers.root });
      }
    }
    // 5. Pod startup
    files.push(...this.podStartupResolvedFiles(pod, rigLayers, rigRoot));
    // 6. Member startup
    if (member.startup) {
      for (const f of member.startup.files) {
        files.push({ ...f, absolutePath: nodePath.resolve(rigRoot, f.path), ownerRoot: rigRoot });
      }
    }

    // 7. Built-in OpenRig onboarding overlay (appended last, does not replace agent guidance)
    const onboardingPath = nodePath.resolve(import.meta.dirname, "../../assets/guidance/openrig-start.md");
    files.push({
      path: "openrig-start.md",
      absolutePath: onboardingPath,
      ownerRoot: nodePath.resolve(import.meta.dirname, "../../assets"),
      deliveryHint: "guidance_merge",
      required: false,
      appliesOn: ["fresh_start", "restore"],
    });
    // The context-entry floor: where skills, help and declared context are. Not gated by the onboarding pack, so every
    // seat gets it; a restore of a seat saved before it existed gets it beside openrig-start.md (withContextEntryFloor).
    files.push({
      path: "openrig-context-entry.md",
      absolutePath: nodePath.resolve(import.meta.dirname, "../../assets/guidance/openrig-context-entry.md"),
      ownerRoot: nodePath.resolve(import.meta.dirname, "../../assets"),
      deliveryHint: "guidance_merge",
      required: false,
      appliesOn: ["fresh_start", "restore"],
    });

    if (rigLayers.defaultOnboardingPack ?? this.deps.onboardingEnabledResolver?.() ?? true) {
      const assetsRoot = nodePath.resolve(import.meta.dirname, "../../assets");
      files.push(
        {
          path: "openrig-onboarding-01.md",
          absolutePath: nodePath.resolve(import.meta.dirname, "../../assets/onboarding/01-world-and-purpose.md"),
          ownerRoot: assetsRoot,
          deliveryHint: "guidance_merge",
          required: true,
          appliesOn: ["fresh_start"],
        },
        {
          path: "openrig-onboarding-02.md",
          absolutePath: nodePath.resolve(import.meta.dirname, "../../assets/onboarding/02-self-and-competent-action.md"),
          ownerRoot: assetsRoot,
          deliveryHint: "guidance_merge",
          required: true,
          appliesOn: ["fresh_start"],
        },
      );
    }

    return this.resolveAutoHints(files, opts.keepUnreadableAuto === true);
  }

  private dedupeProjectedManagedStartupFiles(
    plan: ProjectionPlan,
    files: ResolvedStartupFile[],
  ): ResolvedStartupFile[] {
    const projectedManagedGuidancePaths = new Set(
      plan.entries
        .filter((entry) => entry.category === "guidance" && entry.mergeStrategy === "managed_block")
        .map((entry) => entry.absolutePath),
    );
    return files.filter((file) => {
      if (file.deliveryHint !== "guidance_merge") {
        return true;
      }
      return !projectedManagedGuidancePaths.has(file.absolutePath);
    });
  }

  /**
   * Resolve any remaining 'auto' delivery hints to concrete hints at plan time.
   * Uses the shared resolveConcreteHint resolver (single source of truth).
   * After this, no file should have deliveryHint === 'auto', except an unreadable one when `keepUnreadable` (a reader of
   * the seat's declared skills, never a launch).
   */
  private resolveAutoHints(files: ResolvedStartupFile[], keepUnreadable = false): ResolvedStartupFile[] {
    return files.map((f) => {
      if (f.deliveryHint !== "auto") return f;
      try {
        const content = this.deps.fsOps.readFile(f.absolutePath);
        return { ...f, deliveryHint: resolveConcreteHint(f.path, content, f.orientation) };
      } catch {
        // If file can't be read, default to send_text (safest — delivered after harness ready)
        return keepUnreadable ? f : { ...f, deliveryHint: "send_text" as const };
      }
    });
  }
}
