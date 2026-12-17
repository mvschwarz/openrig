import { SettingsStore } from "./user-settings/settings-store.js";
import type { SeatEnv } from "./seat-env.js";
import { nonInterruptiveSummary } from "../adapters/non-interruptive.js";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import type { LegacyRigSpec as RigSpec } from "./types.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { LegacyRigSpecCodec as RigSpecCodec } from "./rigspec-codec.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import { LegacyRigSpecSchema as RigSpecSchema } from "./rigspec-schema.js"; // TODO: AS-T08b — migrate to pod-aware RigSpec
import type { BootstrapRepository } from "./bootstrap-repository.js";
import type { RuntimeVerifier } from "./runtime-verifier.js";
import type { RequirementsProbeRegistry, RequirementSpec } from "./requirements-probe.js";
import type { ExternalInstallPlanner, ExternalInstallAction } from "./external-install-planner.js";
import type { ExternalInstallExecutor, TaggedAction } from "./external-install-executor.js";
import type { PackageInstallService } from "./package-install-service.js";
import type { RigInstantiator } from "./rigspec-instantiator.js";
import type { FsOps, ResolvedPackage } from "./package-resolver.js";
import { resolvePackage, type ResolveResult } from "./package-resolve-helper.js";
import type { BootstrapStatus } from "./bootstrap-types.js";
// TODO: AS-T12 — migrate to pod-aware bundle source resolver
import type { LegacyBundleSourceResolver as BundleSourceResolver, BundleResolvedSource } from "./bundle-source-resolver.js";
import { materializePodBundle, type PodBundleSourceResolver } from "./bundle-source-resolver.js";
import { unpack } from "./bundle-archive.js";
import { parsePodBundleManifest } from "./bundle-types.js";
import os from "node:os";
import fs from "node:fs";
import { getOpenRigInstallCwdError, resolveLaunchCwd, normalizeCwdOverride, projectCwdReference, ProjectCwdError, type PlannedProjectRoots } from "./cwd-resolution.js";
import { runtimeVersionProbeCwd } from "../adapters/preflight-exec.js";
import { execRuntimeProbe } from "../adapters/runtime-probe-exec.js";
import { routeBundleContents, registerDeclaredBundleProject, routingFailureWarnings, thrownMessage, type BundleContentRouting, type BundleContentRoutingOptions } from "./bundle-content-routing.js";
import { bundleInstallContext, bundleInstallContextLines, isExistingBundleTarget, type BundleInstallContext } from "./bundle-install-context.js";
import { confirmStoppedGenerations } from "./running-name-guard.js";
import { inspectBundleBehaviour } from "./bundle-behaviour-inspect.js";
import { getDaemonVersion } from "./daemon-version.js";
import { unverifiedModelWarning } from "./rigspec-preflight.js";
import { rigNameComposeProjectConflict, withRigName } from "./rig-name-override.js";

/** Bootstrap mode */
export type BootstrapMode = "plan" | "apply";

/** Bootstrap options */
export interface BootstrapOptions {
  mode: BootstrapMode;
  sourceRef: string;
  sourceKind?: string;
  cwdOverride?: string;
  /** One-off launch env from `rig up --env`; used for this launch only and not saved. */
  envOverride?: SeatEnv;
  /** Rig name from `rig up --name`; replaces the spec's `name:` for this rig, which keeps it from then on. */
  rigName?: string;
  autoApprove?: boolean;
  nonInterruptive?: boolean;
  approvedActionKeys?: string[];
  /** Pre-created run ID (route creates run for real-time started event) */
  runId?: string;
  /** Override install target root (required for bundle install apply) */
  targetRoot?: string;
}

/** Stage result */
export interface BootstrapStageResult {
  stage: string;
  status: "ok" | "blocked" | "skipped" | "failed";
  detail: unknown;
}

/** Full bootstrap result */
export interface BootstrapResult {
  /** A started launch failed to remove one-off env from tmux session state. */
  code?: string;
  runId: string;
  status: BootstrapStatus;
  stages: BootstrapStageResult[];
  rigId?: string;
  errors: string[];
  warnings: string[];
  /** Plan-mode action keys for reviewed approval */
  actionKeys?: string[];
  /** What a pod-aware bundle's pre-launch routing did, when it ran */
  bundleRouting?: BundleContentRouting;
  bundleInstall?: BundleInstallContext;
}

import type { PodRigInstantiator } from "./rigspec-instantiator.js";

interface BootstrapOrchestratorDeps {
  db: Database.Database;
  bootstrapRepo: BootstrapRepository;
  runtimeVerifier: RuntimeVerifier;
  probeRegistry: RequirementsProbeRegistry;
  installPlanner: ExternalInstallPlanner;
  installExecutor: ExternalInstallExecutor;
  packageInstallService: PackageInstallService;
  rigInstantiator: RigInstantiator;
  fsOps: FsOps;
  bundleSourceResolver: BundleSourceResolver | null;
  podInstantiator?: PodRigInstantiator;
  podBundleSourceResolver?: PodBundleSourceResolver;
  serviceOrchestrator?: import("./service-orchestrator.js").ServiceOrchestrator;
  rigRepo?: import("./rig-repository.js").RigRepository;
  /** Routes a bundle's declared contents; startup wires it to rescan the live context-pack library. */
  routeBundleContents?: (bundlePath: string, opts?: BundleContentRoutingOptions) => Promise<BundleContentRouting>;
}

/** Generates a deterministic action key for plan->apply identity */
function actionKey(actionKind: string, subjectType: string | null, subjectName: string): string {
  return `${actionKind}:${subjectType ?? ""}:${subjectName}`;
}

/**
 * Top-level bootstrap workflow. Composes all Phase 5 services into a staged pipeline.
 * Transactional by stage, not globally atomic.
 */
export class BootstrapOrchestrator {
  private deps: BootstrapOrchestratorDeps;
  private activeLocks = new Set<string>();

  /** Try to acquire the lock for a sourceRef. Returns false if already locked. */
  tryAcquire(sourceRef: string): boolean {
    const key = nodePath.resolve(sourceRef);
    if (this.activeLocks.has(key)) return false;
    this.activeLocks.add(key);
    return true;
  }

  /** Release the lock for a sourceRef. */
  release(sourceRef: string): void {
    this.activeLocks.delete(nodePath.resolve(sourceRef));
  }

  constructor(deps: BootstrapOrchestratorDeps) {
    // Same-db-handle checks
    if (deps.bootstrapRepo.db !== deps.db) throw new Error("BootstrapOrchestrator: bootstrapRepo must share the same db handle");
    if (deps.runtimeVerifier.db !== deps.db) throw new Error("BootstrapOrchestrator: runtimeVerifier must share the same db handle");
    if (deps.installExecutor.db !== deps.db) throw new Error("BootstrapOrchestrator: installExecutor must share the same db handle");
    if (deps.packageInstallService.db !== deps.db) throw new Error("BootstrapOrchestrator: packageInstallService must share the same db handle");
    this.deps = deps;
  }

  /** Route a bundle's declared skills, plugins, workflow specs, context packs and agent images. Never throws. */
  async routeBundleContents(bundlePath: string, rigName?: string): Promise<BundleContentRouting> {
    try {
      if (this.deps.routeBundleContents) {
        return await (rigName ? this.deps.routeBundleContents(bundlePath, { rigName }) : this.deps.routeBundleContents(bundlePath));
      }
      return await routeBundleContents(bundlePath, { rigName });
    } catch (err) {
      return { routingFailures: [{ kind: "bundle", error: thrownMessage(err) }] };
    }
  }

  async bootstrap(opts: BootstrapOptions): Promise<BootstrapResult> {
    const { mode, sourceRef, autoApprove, approvedActionKeys } = opts;
    const sourceKind = opts.sourceKind ?? "rig_spec";
    const stages: BootstrapStageResult[] = [];
    const errors: string[] = [];
    const warnings: string[] = [];

    // Use pre-created run or create new one
    const run = opts.runId
      ? this.deps.bootstrapRepo.getRun(opts.runId)!
      : this.deps.bootstrapRepo.createRun(sourceKind, sourceRef);
    let seqCounter = 1;

    // --- Stage 1: RESOLVE_SPEC ---
    let spec: RigSpec;
    let specDir: string;
    let bundleSource: BundleResolvedSource | null = null;
    let bundleTempDir: string | null = null;

    if (sourceKind === "rig_bundle") {
      // Peek at bundle manifest to detect schema version
      let bundleSchemaVersion = 1;
      const peekDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "bundle-peek-"));
      try {
        const unpacked = await unpack(sourceRef, peekDir);
        warnings.push(...(unpacked?.warnings ?? []));
        const manifestPath = nodePath.join(peekDir, "bundle.yaml");
        if (fs.existsSync(manifestPath)) {
          const manifestYaml = fs.readFileSync(manifestPath, "utf-8");
          const raw = parsePodBundleManifest(manifestYaml) as Record<string, unknown>;
          if (raw && raw["schema_version"] === 2) {
            bundleSchemaVersion = 2;
          }
        }
      } catch { /* peek failed — fall through to legacy */ }
      finally { try { fs.rmSync(peekDir, { recursive: true, force: true }); } catch {} }

      if (bundleSchemaVersion === 2 && this.deps.podBundleSourceResolver) {
        let podBundleTempDir: string | null = null;
        try {
          const podSource = await this.deps.podBundleSourceResolver.resolve(sourceRef);
          podBundleTempDir = podSource.tempDir;
          warnings.push(...(podSource.warnings ?? []).filter(w => !warnings.includes(w)));
          try {
            const sourceYaml = this.deps.fsOps.readFile(podSource.specPath);
            const sharedProject = rigNameComposeProjectConflict(sourceYaml, opts.rigName);
            if (sharedProject) return this.refuseRigName(run, stages, warnings, sharedProject);
            const rawYaml = withRigName(sourceYaml, opts.rigName);
            // Preview only the new project-relative cwd form. Plans and preflight must not
            // place the carried project; normal routing still owns that before the first launch.
            let plannedProjectRoots: PlannedProjectRoots | undefined;
            let cwdProjectId: string | undefined;
            if (!normalizeCwdOverride(opts.cwdOverride)) {
              const { RigSpecSchema: PodSchema } = await import("./rigspec-schema.js");
              const raw = parsePodBundleManifest(rawYaml) as Record<string, unknown>;
              if (PodSchema.validate(raw).valid) {
                const spec = PodSchema.normalize(raw);
                const refs = spec.pods.flatMap(pod => pod.members.map(member => projectCwdReference(member.cwd))).filter(ref => ref !== undefined);
                if (refs.length) {
                  const manifest = parsePodBundleManifest(fs.readFileSync(nodePath.join(podSource.tempDir, "bundle.yaml"), "utf-8")) as Record<string, unknown>;
                  const preview = registerDeclaredBundleProject(podSource.tempDir, manifest, { plan: true, rigName: spec.name });
                  if (preview && refs.some(ref => ref.id === preview.projectId)) {
                    if (preview.status === "conflict") throw new Error(`Project cwd '${preview.projectId}': ${preview.detail}. Correct the project registration or supply --cwd.`);
                    cwdProjectId = preview.projectId;
                    plannedProjectRoots = { [preview.projectId]: preview.projectRoot };
                  }
                }
              }
            }
            specDir = nodePath.dirname(podSource.specPath);
            let installRoot: string | undefined;
            stages.push({ stage: "resolve_spec", status: "ok", detail: { specName: podSource.manifest.name, source: "pod_bundle" } });

            const parsedSpec = parsePodBundleManifest(rawYaml) as Record<string, unknown>;
            const serviceBundleTarget = Boolean(opts.targetRoot && parsedSpec?.services && typeof parsedSpec.services === "object"
              && new SettingsStore().resolveOne("bundle.services_enabled").value === true);
            const planningServices = mode === "plan" && serviceBundleTarget;
            const context = bundleInstallContext(this.deps.db, typeof parsedSpec?.name === "string" ? parsedSpec.name : "", {
              name: podSource.manifest.name, version: podSource.manifest.version, source: sourceRef,
            });
            if (context.existing.length > 0) {
              const lines = bundleInstallContextLines(context);
              if ((mode === "apply" || planningServices) && context.existing.some(rig => rig.state === "running")) {
                const message = [...lines, "No bundle files were written and no team was created or launched."].join("\n");
                stages.push({ stage: "import_rig", status: "failed", detail: { code: "rig_name_running", message } });
                this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
                return { runId: run.id, status: "failed", stages, errors: [message], warnings, bundleInstall: context };
              }
              warnings.push(...bundleInstallContextLines(context, mode === "plan"));
            }
            // Service-backed archives still require an opted-in durable target.
            try {
              const parsed = parsePodBundleManifest(rawYaml) as Record<string, unknown>;
              if (!serviceBundleTarget && parsed && typeof parsed === "object" && parsed["services"] && typeof parsed["services"] === "object") {
                const msg = "Service-backed rigs cannot be launched from .rigbundle archives. The services block requires a stable source directory. Use the source directory path instead: rig up <path/to/rig.yaml>";
                stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "services_unsupported", error: msg } });
                errors.push(msg);
                this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
                return { runId: run.id, status: "failed" as BootstrapStatus, stages, errors, warnings };
              }
            } catch { /* YAML parse failure — let handlePodAwareSpec deal with it */ }

            // A service bundle needs Docker Compose v2. An install stops here, before the install target is written or a
            // team is created. A plan says so and goes on: it may be previewing an install for a machine that has Compose.
            if (serviceBundleTarget && (opts.mode === "apply" || planningServices) && this.deps.serviceOrchestrator) {
              const compose = await this.deps.serviceOrchestrator.composeAvailable();
              if (!compose.ok && planningServices) {
                warnings.push(`${compose.message} An install on this machine would stop before writing the install target or creating a team.`);
              } else if (!compose.ok) {
                const msg = `${compose.message} The install target wasn't written and no team was created.`;
                stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "compose_missing", error: msg } });
                errors.push(msg);
                this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
                return { runId: run.id, status: "failed" as BootstrapStatus, stages, errors, warnings };
              }
            }

            // Apply with an explicit target: launch from a copy of the bundle in the
            // target, not from the temp extraction removed in the finally below —
            // otherwise `cwd: "."`, the spec dir and agent refs point at a deleted dir.
            // An opted-in service plan runs the same target checks without copying.
            if ((opts.mode === "apply" || planningServices) && opts.targetRoot) {
              const targetRoot = nodePath.resolve(opts.targetRoot);
              const replacingOwnTarget = isExistingBundleTarget(context, targetRoot, this.deps.db);
              const tmux = this.deps.podInstantiator?.["deps"]?.tmuxAdapter;
              if (replacingOwnTarget && tmux?.probeSession) {
                // The instantiator repeats this under its name lock. This early
                // read keeps a known-live or uncertain old session's files intact.
                const stopped = await confirmStoppedGenerations(this.deps.db, context.existing.map(rig => rig.rigId), tmux.probeSession.bind(tmux),
                  opts.mode === "apply" ? tmux.startServer?.bind(tmux) : undefined);
                if (!stopped.ok) {
                  const message = `Could not confirm the existing team is stopped: ${stopped.reason}. No target files were written and no team was created.`;
                  stages.push({ stage: "import_rig", status: "failed", detail: { code: "generation_unconfirmed", message } });
                  this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
                  return { runId: run.id, status: "failed", stages, errors: [message], warnings: [...warnings, ...context.resolutions], bundleInstall: context };
                }
              }
              const materialized = materializePodBundle(podSource.tempDir, targetRoot, replacingOwnTarget, planningServices);
              if (!materialized.ok) {
                const shown = materialized.conflicts.slice(0, 10).join(", ");
                const more = materialized.conflicts.length > 10 ? ` (and ${materialized.conflicts.length - 10} more)` : "";
                const msg = `Install target ${targetRoot} already has different content at bundle path(s): ${shown}${more}. Nothing was written. Choose an empty or dedicated --target directory.`;
                stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "target_conflict", error: msg, conflicts: materialized.conflicts } });
                errors.push(msg);
                this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
                return { runId: run.id, status: "failed" as BootstrapStatus, stages, errors, warnings };
              }
              if (planningServices) {
                const behaviour = inspectBundleBehaviour(podSource.tempDir, {
                  manifest: { schema_version: 2, rig_spec: podSource.manifest.rigSpec },
                  generator: { openrigVersion: getDaemonVersion() }, digestValid: true, filesVerified: true, servicesEnabled: true,
                });
                stages.push({ stage: "services_plan", status: "ok", detail: {
                  targetRoot, materialised: false,
                  start: "Services start only after the target is materialised, through the existing boot and health gate.",
                  ...(behaviour.state === "generated" ? { services: behaviour.services, unknownBeforeLaunch: behaviour.unknownBeforeLaunch } : { viewUnavailable: behaviour.reason }),
                } });
                warnings.push(`Plan only: no bundle files were written to ${targetRoot} and no services were started.`);
              } else {
                if (materialized.backupPath) warnings.push(`Existing target files were preserved at ${materialized.backupPath} before installing the replacement. Unrelated target files were kept.`);
                installRoot = fs.realpathSync.native(targetRoot);
                specDir = nodePath.dirname(nodePath.join(targetRoot, podSource.manifest.rigSpec));
                warnings.push(`Bundle files are installed in ${targetRoot}; a later launch failure does not remove them.`);
              }
            }

            const result = await this.handlePodAwareSpec(opts, run, rawYaml, specDir, stages, errors, warnings, installRoot, plannedProjectRoots, cwdProjectId);
            if (mode === "apply" && result.status === "failed") result.warnings.push(...context.resolutions);
            return { ...result, bundleInstall: { ...context, resolutions: mode === "apply" && result.status === "completed" ? [] : context.resolutions } };
          } finally {
            if (podBundleTempDir) this.deps.podBundleSourceResolver.cleanup(podBundleTempDir);
          }
        } catch (err) {
          const msg = (err as Error).message;
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "bundle_error", error: msg } });
          errors.push(msg);
          this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
          return { runId: run.id, status: "failed", stages, errors, warnings };
        }
      }

      // Legacy v1 bundle path
      if (!this.deps.bundleSourceResolver) {
        throw new Error("BundleSourceResolver required for rig_bundle source kind");
      }
      try {
        bundleSource = await this.deps.bundleSourceResolver.resolve(sourceRef);
        bundleTempDir = bundleSource.tempDir;
        warnings.push(...(bundleSource.warnings ?? []).filter(w => !warnings.includes(w)));
        specDir = nodePath.dirname(bundleSource.specPath);
        const rawYaml = withRigName(this.deps.fsOps.readFile(bundleSource.specPath), opts.rigName);
        const raw = RigSpecCodec.parse(rawYaml);
        const validation = RigSpecSchema.validate(raw);
        if (!validation.valid) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "validation_failed", errors: validation.errors } });
          this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
          return { runId: run.id, status: "failed", stages, errors: validation.errors, warnings };
        }
        spec = this.resolveLegacyNodeCwds(RigSpecSchema.normalize(raw), specDir, opts.cwdOverride);
        stages.push({ stage: "resolve_spec", status: "ok", detail: { specName: spec.name, specVersion: spec.schemaVersion, source: "rig_bundle" } });
      } catch (err) {
        const msg = (err as Error).message;
        if (err instanceof ProjectCwdError) return this.cwdPreflightFailure(run, stages, warnings, msg);
        stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "bundle_error", error: msg } });
        errors.push(msg);
        this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
        return { runId: run.id, status: "failed", stages, errors, warnings };
      }
    } else {
      // Direct rig_spec path — detect format BEFORE legacy validation
      try {
        specDir = nodePath.dirname(nodePath.resolve(sourceRef));
        const sourceYaml = this.deps.fsOps.readFile(nodePath.resolve(sourceRef));
        const sharedProject = rigNameComposeProjectConflict(sourceYaml, opts.rigName);
        if (sharedProject) return this.refuseRigName(run, stages, warnings, sharedProject);
        const rawYaml = withRigName(sourceYaml, opts.rigName);
        const raw = RigSpecCodec.parse(rawYaml) as Record<string, unknown> | null;

        // Pod-aware format detection: if has pods[], delegate to PodRigInstantiator
        if (raw && Array.isArray(raw["pods"]) && this.deps.podInstantiator) {
          return this.handlePodAwareSpec(opts, run, rawYaml, specDir, stages, errors, warnings);
        }

        // Legacy path: validate as flat-node spec
        const validation = RigSpecSchema.validate(raw);
        if (!validation.valid) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "validation_failed", errors: validation.errors } });
          this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
          return { runId: run.id, status: "failed", stages, errors: validation.errors, warnings };
        }
        spec = this.resolveLegacyNodeCwds(RigSpecSchema.normalize(raw), specDir, opts.cwdOverride);
        const cwdError = spec.nodes
          .map((node) => getOpenRigInstallCwdError(node.cwd ?? specDir, opts.cwdOverride))
          .find((error): error is string => Boolean(error));
        if (cwdError) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "invalid_cwd", error: cwdError } });
          this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
          return { runId: run.id, status: "failed", stages, errors: [cwdError], warnings };
        }
        stages.push({ stage: "resolve_spec", status: "ok", detail: { specName: spec.name, specVersion: spec.schemaVersion } });
      } catch (err) {
        const msg = (err as Error).message;
        if (err instanceof ProjectCwdError) return this.cwdPreflightFailure(run, stages, warnings, msg);
        const code = (err as NodeJS.ErrnoException).code === "ENOENT" ? "file_not_found"
          : msg.includes("YAML") || msg.includes("parse") ? "parse_error"
          : "read_error";
        stages.push({ stage: "resolve_spec", status: "failed", detail: { code, error: msg } });
        errors.push(msg);
        this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
        return { runId: run.id, status: "failed", stages, errors, warnings };
      }
    }

    // Wrap remaining stages in try/finally for bundle temp cleanup (legacy path)
    try { return await this.executeStages(opts, run, spec, specDir, bundleSource, stages, errors, warnings, seqCounter); }
    finally { if (bundleTempDir && this.deps.bundleSourceResolver) this.deps.bundleSourceResolver.cleanup(bundleTempDir); }
  }

  private async executeStages(
    opts: BootstrapOptions,
    run: { id: string },
    spec: RigSpec,
    specDir: string,
    bundleSource: BundleResolvedSource | null,
    stages: BootstrapStageResult[],
    errors: string[],
    warnings: string[],
    seqCounter: number,
  ): Promise<BootstrapResult> {
    const { mode, autoApprove, approvedActionKeys } = opts;

    if (mode === "plan") {
      for (const node of spec.nodes) {
        if (node.model) warnings.push(unverifiedModelWarning(node.id, node.model));
      }
    }

    // --- Stage 2: RESOLVE_PACKAGES ---
    const packageRefs = new Set<string>();
    for (const node of spec.nodes) {
      if (node.packageRefs) {
        for (const ref of node.packageRefs) {
          packageRefs.add(ref);
        }
      }
    }

    const resolvedPackages: Map<string, ResolveResult & { ok: true }> = new Map();
    const unresolvedRefs: string[] = [];

    for (const ref of packageRefs) {
      // Bundle path: lookup in packageRefMap
      if (bundleSource) {
        const bundleResolved = bundleSource.packageRefMap[ref];
        if (bundleResolved) {
          resolvedPackages.set(ref, { ok: true, resolved: bundleResolved });
          continue;
        }
        // Ref not in bundle map — try local resolution as fallback
      }

      // Check for unsupported schemes
      if (ref.includes("github:") || ref.includes("://")) {
        errors.push(`Unsupported package ref scheme: '${ref}'`);
        unresolvedRefs.push(ref);
        continue;
      }

      // Strip local: prefix if present
      const cleanRef = ref.startsWith("local:") ? ref.slice(6) : ref;
      const result = resolvePackage(cleanRef, specDir, this.deps.fsOps);
      if (result.ok) {
        resolvedPackages.set(ref, result);
      } else {
        const errMsg = result.kind === "validation" ? result.errors.join("; ") : result.error;
        errors.push(`Failed to resolve package '${ref}': ${errMsg}`);
        unresolvedRefs.push(ref);
      }
    }

    if (unresolvedRefs.length > 0) {
      stages.push({ stage: "resolve_packages", status: "blocked", detail: { unresolved: unresolvedRefs, errors } });
      this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
      return { runId: run.id, status: "failed", stages, errors, warnings };
    }
    stages.push({ stage: "resolve_packages", status: "ok", detail: { resolved: [...resolvedPackages.keys()] } });

    // --- Stage 3: VERIFY_RUNTIMES ---
    const runtimes = new Set<string>(["tmux"]);
    for (const node of spec.nodes) {
      if (node.runtime) runtimes.add(node.runtime);
    }

    const verifications = await this.deps.runtimeVerifier.verifyAll([...runtimes]);
    const runtimeBlocked: string[] = [];
    // A runtime that isn't on PATH and one that is but failed its check (for example a probe that didn't answer
    // within its bound) both block, and the summary says which.
    const runtimeNotFound: string[] = [];
    const runtimeFailed: string[] = [];

    for (const v of verifications) {
      if (mode === "apply") {
        this.deps.bootstrapRepo.journalAction(run.id, seqCounter++, "runtime_check", null, v.runtime, v.status === "verified" || v.status === "degraded" ? "completed" : "failed", {
          detailJson: JSON.stringify({ version: v.version, status: v.status, error: v.error }),
        });
      }

      if (v.status === "not_found" || v.status === "error") {
        runtimeBlocked.push(v.runtime);
        if (v.status === "not_found") runtimeNotFound.push(v.runtime);
        else runtimeFailed.push(`Required runtime ${v.runtime} could not be verified: ${v.error ?? "unknown error"}`);
      }
      if (v.status === "degraded") {
        warnings.push(`${v.runtime} is degraded but not blocking`);
      }
    }

    if (runtimeBlocked.length > 0 && mode === "apply") {
      stages.push({ stage: "verify_runtimes", status: "blocked", detail: { blocked: runtimeBlocked } });
      if (runtimeNotFound.length > 0) errors.push(`Required runtimes not found: ${runtimeNotFound.join(", ")}`);
      errors.push(...runtimeFailed);
      this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
      return { runId: run.id, status: "failed", stages, errors, warnings };
    }
    stages.push({
      stage: "verify_runtimes",
      status: runtimeBlocked.length > 0 ? "blocked" : "ok",
      detail: { verifications: verifications.map((v) => ({ runtime: v.runtime, status: v.status })) },
    });

    // --- Stage 4: PROBE_REQUIREMENTS ---
    const requirementMap = new Map<string, RequirementSpec>();
    for (const [, resolved] of resolvedPackages) {
      const manifest = resolved.resolved.manifest;
      if (manifest.requirements?.cliTools) {
        for (const tool of manifest.requirements.cliTools) {
          const key = `cli_tool:${tool.name}`;
          if (!requirementMap.has(key)) {
            requirementMap.set(key, { name: tool.name, kind: "cli_tool", installHints: tool.installHints });
          }
        }
      }
      if (manifest.requirements?.systemPackages) {
        for (const pkg of manifest.requirements.systemPackages) {
          const key = `system_package:${pkg.name}`;
          if (!requirementMap.has(key)) {
            requirementMap.set(key, { name: pkg.name, kind: "system_package" });
          }
        }
      }
    }

    const uniqueRequirements = [...requirementMap.values()];
    const probeResults = await this.deps.probeRegistry.probeAll(uniqueRequirements);

    for (const probe of probeResults) {
      if (mode === "apply") {
        this.deps.bootstrapRepo.journalAction(run.id, seqCounter++, "requirement_check", probe.kind, probe.name, "completed", {
          detailJson: JSON.stringify({ status: probe.status, detectedPath: probe.detectedPath, version: probe.version }),
        });
      }
    }

    stages.push({
      stage: "probe_requirements",
      status: "ok",
      detail: {
        probed: probeResults.length,
        results: probeResults.map((p) => ({
          name: p.name,
          kind: p.kind,
          status: p.status,
          version: p.version,
          detectedPath: p.detectedPath,
        })),
      },
    });

    // --- Stage 5: BUILD_INSTALL_PLAN ---
    const installPlan = this.deps.installPlanner.planInstalls(probeResults);

    // Check for manual_only blocking
    const hasManualOnly = installPlan.manualOnly.length > 0;

    // Build action keys for plan output
    const allActionKeys: string[] = installPlan.actions.map((a) =>
      actionKey("external_install", a.kind, a.requirementName)
    );

    stages.push({
      stage: "build_install_plan",
      status: hasManualOnly ? "blocked" : "ok",
      detail: {
        autoApprovable: installPlan.autoApprovable.length,
        manualOnly: installPlan.manualOnly.length,
        alreadyInstalled: installPlan.alreadyInstalled.length,
        actions: installPlan.actions.map((a) => ({
          key: actionKey("external_install", a.kind, a.requirementName),
          requirementName: a.requirementName,
          classification: a.classification,
          commandPreview: a.commandPreview,
          provider: a.provider,
        })),
      },
    });

    // *** PLAN MODE STOPS HERE ***
    if (mode === "plan") {
      return { runId: run.id, status: "planned", stages, errors, warnings, actionKeys: allActionKeys };
    }

    // --- APPLY MODE: Check manual_only blocks ---
    if (hasManualOnly) {
      errors.push(`${installPlan.manualOnly.length} manual-only requirements cannot be auto-installed: ${installPlan.manualOnly.map((a) => a.requirementName).join(", ")}`);
      this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
      return { runId: run.id, status: "failed", stages, errors, warnings };
    }

    // --- Stage 6: EXECUTE_EXTERNAL_INSTALLS ---
    const taggedActions: TaggedAction[] = installPlan.actions.map((a) => {
      const key = actionKey("external_install", a.kind, a.requirementName);
      let approved = false;
      if (autoApprove && a.classification === "auto_approvable") {
        approved = true;
      } else if (approvedActionKeys?.includes(key)) {
        approved = true;
      }
      return { action: a, approved };
    });

    // Warn for unknown approved keys
    if (approvedActionKeys) {
      const validKeys = new Set(taggedActions.map((t) => actionKey("external_install", t.action.kind, t.action.requirementName)));
      for (const key of approvedActionKeys) {
        if (!validKeys.has(key)) {
          warnings.push(`Unknown approved action key ignored: '${key}'`);
        }
      }
    }

    // Block if external installs exist but none are approved
    const anyApproved = taggedActions.some((t) => t.approved);
    const hasActionableInstalls = taggedActions.some((t) => t.action.classification !== "manual_only" && t.action.commandPreview);
    if (hasActionableInstalls && !anyApproved) {
      errors.push("External installs require approval. Use --yes for auto-approvable actions, or provide approvedActionKeys.");
      stages.push({ stage: "execute_external_installs", status: "blocked", detail: { reason: "no approval provided" } });
      this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
      return { runId: run.id, status: "failed", stages, errors, warnings };
    }

    const execSummary = await this.deps.installExecutor.execute(run.id, taggedActions, seqCounter);
    seqCounter += taggedActions.length;

    const hasExecFailures = execSummary.failed.length > 0;
    stages.push({
      stage: "execute_external_installs",
      status: hasExecFailures ? "failed" : "ok",
      detail: { completed: execSummary.completed.length, failed: execSummary.failed.length, skipped: execSummary.skipped.length },
    });

    // A native installer can exit successfully without exposing a usable CLI
    // to this daemon (for example, a PATH update needs a new login).
    const nativeIncomplete = [...execSummary.failed, ...execSummary.skipped].filter(result =>
      taggedActions.some(({ action }) => action.requirementName === result.requirementName && action.provider === "winget"));
    if (nativeIncomplete.length) {
      errors.push(`Windows dependency installation did not complete for: ${nativeIncomplete.map(result => result.requirementName).join(", ")}. Inspect the recorded install result before retrying; the host may already have changed.`);
      this.deps.bootstrapRepo.updateRunStatus(run.id, "partial");
      return { runId: run.id, status: "partial", stages, errors, warnings };
    }
    const nativeCompleted = new Set(execSummary.completed.filter(result =>
      taggedActions.some(({ action }) => action.requirementName === result.requirementName && action.provider === "winget"))
      .map(result => result.requirementName));
    if (nativeCompleted.size) {
      const requirements = uniqueRequirements.filter(requirement => nativeCompleted.has(requirement.name));
      try {
        const verified = await this.deps.probeRegistry.probeAll(requirements);
        const ready = requirements.every(requirement => verified.some(result => result.name === requirement.name && result.status === "installed"));
        stages.push({ stage: "verify_external_installs", status: ready ? "ok" : "blocked", detail: { results: verified } });
        this.deps.bootstrapRepo.journalAction(run.id, seqCounter++, "requirement_check", null, "post-install", ready ? "completed" : "failed", {
          detailJson: JSON.stringify(verified),
        });
        if (!ready) {
          errors.push("WinGet returned success, but installed tools are not verified on the daemon PATH. Resolve the requirement before retrying bootstrap; an installation may already have changed the host.");
          this.deps.bootstrapRepo.updateRunStatus(run.id, "partial");
          return { runId: run.id, status: "partial", stages, errors, warnings };
        }
      } catch (error) {
        stages.push({ stage: "verify_external_installs", status: "blocked", detail: { error: thrownMessage(error) } });
        errors.push("Post-install tool observation failed; installation outcome is retained but tool readiness is unknown.");
        this.deps.bootstrapRepo.updateRunStatus(run.id, "partial");
        return { runId: run.id, status: "partial", stages, errors, warnings };
      }
    }

    // --- Stage 7: INSTALL_PACKAGES ---
    let packageInstallFailed = false;
    for (const [ref, resolved] of resolvedPackages) {
      const runtimesForRef = new Set<string>();
      for (const node of spec.nodes) {
        if (node.packageRefs?.includes(ref) && node.runtime) {
          runtimesForRef.add(node.runtime);
        }
      }
      // Install once per runtime that references this package
      const runtimes = runtimesForRef.size > 0 ? [...runtimesForRef] : ["claude-code"];
      for (const rt of runtimes) {
        const runtime = rt as "claude-code" | "codex";
        const outcome = this.deps.packageInstallService.install({
          resolved: resolved.resolved,
          targetRoot: opts.targetRoot ?? specDir,
          runtime,
          allowMerge: true,
          bootstrapId: run.id,
          fsOps: this.deps.fsOps,
        });

        this.deps.bootstrapRepo.journalAction(run.id, seqCounter++, "package_install", runtime, resolved.resolved.manifest.name, outcome.ok ? "completed" : "failed", {
          detailJson: JSON.stringify(outcome),
        });

        if (!outcome.ok) {
          errors.push(`Package install failed for '${ref}' (${runtime}): ${outcome.message}`);
          packageInstallFailed = true;
        } else {
          // A file the install left as it is, and why: the rest installed, and the rig still imports.
          for (const note of outcome.notes ?? []) warnings.push(`Package '${ref}' (${runtime}): ${note}`);
          for (const warning of outcome.warnings ?? []) warnings.push(`Package '${ref}' (${runtime}): ${warning}`);
        }
      }
    }

    stages.push({
      stage: "install_packages",
      status: packageInstallFailed ? "failed" : "ok",
      detail: { installed: resolvedPackages.size },
    });

    // --- Stage 8: IMPORT_RIG ---
    // Skip rig import if package installs failed — a rig without its packages is broken
    if (packageInstallFailed) {
      errors.push("Rig import skipped due to package install failures");
      stages.push({ stage: "import_rig", status: "skipped", detail: { reason: "package install failures" } });
      this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
      return { runId: run.id, status: "failed", stages, errors, warnings };
    }

    const nonInterruptive = opts.nonInterruptive ?? (new SettingsStore().resolveOne("launch.non_interruptive").value === true);
    const instantiateOutcome = await this.deps.rigInstantiator.instantiate(spec, { nonInterruptive, ...(opts.envOverride ? { env: opts.envOverride } : {}) });
    if ((instantiateOutcome.ok || "rigId" in instantiateOutcome) && (nonInterruptive || opts.nonInterruptive === false)) warnings.push(nonInterruptiveSummary(nonInterruptive));

    this.deps.bootstrapRepo.journalAction(run.id, seqCounter++, "rig_import", null, spec.name, instantiateOutcome.ok ? "completed" : "failed", {
      detailJson: JSON.stringify(instantiateOutcome),
    });

    if (!instantiateOutcome.ok) {
      errors.push(`Rig import failed: ${"message" in instantiateOutcome ? instantiateOutcome.message : instantiateOutcome.code}`);
      stages.push({ stage: "import_rig", status: "failed", detail: instantiateOutcome });
      const finalStatus: BootstrapStatus = hasExecFailures || packageInstallFailed ? "partial" : "failed";
      this.deps.bootstrapRepo.updateRunStatus(run.id, finalStatus);
      return { runId: run.id, status: finalStatus, stages, errors, warnings };
    }

    const failedNodes = instantiateOutcome.result.nodes.filter((n) => n.status === "failed");
    stages.push({ stage: "import_rig", status: failedNodes.length > 0 ? "failed" : "ok", detail: instantiateOutcome.result });
    errors.push(...failedNodes.map((n) => `${n.logicalId}: ${n.error ?? "launch failed"}`));
    if (instantiateOutcome.result.warnings?.length) {
      warnings.push(...instantiateOutcome.result.warnings);
    }

    // --- DONE ---
    const finalStatus: BootstrapStatus = hasExecFailures || packageInstallFailed || failedNodes.length > 0 ? "partial" : "completed";
    this.deps.bootstrapRepo.updateRunStatus(run.id, finalStatus, { rigId: instantiateOutcome.result.rigId });

    return {
      runId: run.id,
      status: finalStatus,
      stages,
      rigId: instantiateOutcome.result.rigId,
      errors,
      warnings,
    };
  }

  // -- Pod-aware bootstrap path --

  private refuseRigName(run: { id: string }, stages: BootstrapStageResult[], warnings: string[], message: string): BootstrapResult {
    stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "rig_name_compose_project", error: message } });
    this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
    return { runId: run.id, status: "failed", stages, errors: [message], warnings };
  }

  private async handlePodAwareSpec(
    opts: BootstrapOptions,
    run: { id: string },
    rigSpecYaml: string,
    specDir: string,
    stages: BootstrapStageResult[],
    errors: string[],
    warnings: string[],
    installRoot?: string,
    plannedProjectRoots?: PlannedProjectRoots,
    cwdProjectId?: string,
  ): Promise<BootstrapResult> {
    const { mode } = opts;
    const podInstantiator = this.deps.podInstantiator!;
    const rigRoot = specDir;

    if (mode === "plan") {
      // Plan mode: validate + preflight only
      const { rigPreflight } = await import("./rigspec-preflight.js");
      const { RigSpecCodec: PodCodec } = await import("./rigspec-codec.js");
      const { RigSpecSchema: PodSchema, sessionNameCollisions } = await import("./rigspec-schema.js");

      try {
        const raw = PodCodec.parse(rigSpecYaml);
        const validation = PodSchema.validate(raw);
        if (!validation.valid) {
          stages.push({ stage: "resolve_spec", status: "failed", detail: { code: "validation_failed", errors: validation.errors } });
          this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
          return { runId: run.id, status: "failed", stages, errors: validation.errors, warnings };
        }
        const spec = PodSchema.normalize(raw as Record<string, unknown>);
        stages.push({ stage: "resolve_spec", status: "ok", detail: { specName: spec.name, specVersion: spec.version } });

        const execFn = (cmd: string) => execRuntimeProbe("bootstrap.plan.preflight", cmd, { cwd: runtimeVersionProbeCwd(cmd) });
        const preflight = await rigPreflight({
          rigSpecYaml,
          rigRoot,
          cwdOverride: opts.cwdOverride,
          plannedProjectRoots,
          fsOps: podInstantiator["deps"].fsOps,
          skillsRoot: podInstantiator.resolveSkillsRoot?.(),
          exec: execFn,
        });

        stages.push({
          stage: "preflight",
          status: preflight.ready ? "ok" : "blocked",
          detail: { errors: preflight.errors, warnings: preflight.warnings },
        });

        this.deps.bootstrapRepo.updateRunStatus(run.id, preflight.ready ? "planned" : "failed");
        return {
          runId: run.id,
          status: preflight.ready ? "planned" : "failed",
          stages,
          errors: preflight.errors,
          warnings: [...warnings, ...sessionNameCollisions(raw), ...preflight.warnings],
        };
      } catch (err) {
        stages.push({ stage: "resolve_spec", status: "failed", detail: { error: (err as Error).message } });
        this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
        return { runId: run.id, status: "failed", stages, errors: [(err as Error).message], warnings };
      }
    }

    // Apply mode: full instantiation via PodRigInstantiator
    // If services exist, the prelaunch hook boots them between topology creation and node launch.
    // A bundle's declared contents are routed in the same hook, so every seat's first turn can see them.
    const serviceHook = await this.buildServicePrelaunchHook(rigSpecYaml, rigRoot, stages, errors);
    let bundleRouting: BundleContentRouting | undefined;
    const bundleHook = opts.sourceKind === "rig_bundle"
      ? async (): Promise<{ ok: true } | { ok: false; code: string; message: string }> => {
          // Ordinary routing failures remain warnings. A referenced carried project must
          // actually register before a member can resolve its project cwd.
          try {
            bundleRouting = await this.routeBundleContents(opts.sourceRef, cwdProjectId ? opts.rigName : undefined);
          } catch (err) {
            bundleRouting = { routingFailures: [{ kind: "bundle", error: thrownMessage(err) }] };
          }
          const failureWarnings = routingFailureWarnings(bundleRouting);
          stages.push({ stage: "route_bundle_contents", status: failureWarnings.length > 0 ? "failed" : "ok", detail: bundleRouting });
          warnings.push(...(bundleRouting.warnings ?? []).filter(w => !warnings.includes(w)), ...failureWarnings);
          if (cwdProjectId && (!bundleRouting.projectRegistration || bundleRouting.projectRegistration.status === "conflict" || bundleRouting.projectRegistration.projectId !== cwdProjectId)) {
            return { ok: false, code: "project_cwd_failed", message: `Project cwd '${cwdProjectId}' could not be registered: ${failureWarnings.join("; ") || "no project registration result"}. Correct the project registration or supply --cwd.` };
          }
          return { ok: true };
        }
      : undefined;
    const prelaunchHook = serviceHook && bundleHook
      ? async (...args: Parameters<typeof serviceHook>) => {
          const serviceResult = await serviceHook(...args);
          if (!serviceResult.ok) return serviceResult;
          const bundleResult = await bundleHook();
          if (!bundleResult.ok) { await serviceResult.rollback?.(); return bundleResult; }
          return serviceResult;
        }
      : serviceHook ?? bundleHook;
    let declaredNonInterruptive: boolean | undefined;
    try {
      const raw = RigSpecCodec.parse(rigSpecYaml) as Record<string, unknown> | null;
      if (typeof raw?.["non_interruptive"] === "boolean") declaredNonInterruptive = raw["non_interruptive"];
    } catch { /* The instantiator returns the existing structured validation failure. */ }
    const nonInterruptive = opts.nonInterruptive ?? declaredNonInterruptive ?? (new SettingsStore().resolveOne("launch.non_interruptive").value === true);
    const outcome = await podInstantiator.instantiate(rigSpecYaml, rigRoot, { nonInterruptive, cwdOverride: opts.cwdOverride, env: opts.envOverride, prelaunchHook, installRoot, plannedProjectRoots });
    if ((outcome.ok || "rigId" in outcome) && (nonInterruptive || opts.nonInterruptive === false)) warnings.push(nonInterruptiveSummary(nonInterruptive));
    const withRouting = (r: BootstrapResult): BootstrapResult => (bundleRouting ? { ...r, bundleRouting } : r);

    if (!outcome.ok) {
      // OPR.0.3.2.CT — attention_required is a recoverable outcome
      // (rig + sessions preserved). Surface it distinctly from terminal
      // failure so the route can return a 3-part error pointing the
      // operator at the approve→resume path. The bootstrap run status
      // is `partial` (not `failed`) because the rig exists and is
      // operator-actionable.
      if (outcome.code === "attention_required") {
        const attentionMsg = (outcome as { message: string }).message;
        const attentionNodes = (outcome as { attentionNodes: import("./types.js").AttentionNode[] }).attentionNodes;
        stages.push({
          stage: "import_rig",
          status: "blocked",
          detail: {
            code: "attention_required",
            message: attentionMsg,
            attentionNodes,
          },
        });
        this.deps.bootstrapRepo.updateRunStatus(run.id, "partial", { rigId: (outcome as { rigId: string }).rigId });
        return withRouting({
          runId: run.id,
          status: "partial",
          stages,
          rigId: (outcome as { rigId: string }).rigId,
          errors: [attentionMsg],
          warnings: [...warnings, ...((outcome as { warnings?: string[] }).warnings ?? [])],
        });
      }
      const outErrors = outcome.code === "validation_failed" || outcome.code === "preflight_failed"
        ? (outcome as { errors: string[] }).errors
        : [(outcome as { message: string }).message];
      const outWarnings = (outcome as { warnings?: string[] }).warnings ?? [];
      stages.push({ stage: "import_rig", status: "failed", detail: { code: outcome.code } });
      this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
      return withRouting({ runId: run.id, status: "failed", stages, errors: outErrors, warnings: [...warnings, ...outWarnings] });
    }

    const result = outcome.result;
    const anyFailed = result.nodes.some((n) => n.status === "failed");
    const anyAttention = result.nodes.some((n) => n.status === "attention_required");

    // OPR.0.3.2.CT (guard verdict BLOCKER 1):
    // attention_required nodes are recoverable but NOT done — the
    // launch is partial and the operator needs the same inspection
    // surface the all-attention path already gets. Treating mixed
    // launched+attention as "completed" would hide the parked seat
    // behind a 201 success response. finalStatus is partial whenever
    // any node is failed OR attention_required; the import_rig stage
    // is "blocked" (not "ok") with attentionNodes detail so the route
    // can build the 3-part error from the same path the all-attention
    // case uses.
    const finalStatus: BootstrapStatus = anyFailed || anyAttention ? "partial" : "completed";

    if (anyAttention) {
      const attentionNodes: import("./types.js").AttentionNode[] = result.nodes
        .filter((n) => n.status === "attention_required")
        .map((n) => ({
          logicalId: n.logicalId,
          sessionName: n.sessionName ?? "",
          evidence: n.evidence,
          reason: n.error ?? "node awaiting attention",
        }));
      const message = `${attentionNodes.length} node${attentionNodes.length === 1 ? " requires" : "s require"} attention before becoming interactive. Inspect the affected sessions and reasons before choosing recovery.`;
      stages.push({
        stage: "import_rig",
        status: "blocked",
        detail: {
          code: "attention_required",
          message,
          rigId: result.rigId,
          specName: result.specName,
          nodes: result.nodes,
          attentionNodes,
        },
      });
    } else {
      stages.push({
        stage: "import_rig",
        status: anyFailed ? "failed" : "ok",
        detail: { rigId: result.rigId, specName: result.specName, nodes: result.nodes },
      });
    }
    if (result.warnings?.length) {
      warnings.push(...result.warnings);
    }

    this.deps.bootstrapRepo.updateRunStatus(run.id, finalStatus, { rigId: result.rigId });
    return withRouting({
      runId: run.id,
      status: finalStatus,
      stages,
      rigId: result.rigId,
      errors: result.nodes.filter((n) => n.error).map((n) => n.error!),
      warnings,
    });
  }

  /**
   * Build a prelaunch hook for the service gate. Returns undefined if no services
   * are configured or no ServiceOrchestrator is available.
   */
  private async buildServicePrelaunchHook(
    rigSpecYaml: string,
    rigRoot: string,
    stages: BootstrapStageResult[],
    errors: string[],
  ): Promise<((rigId: string, replacedRigIds?: readonly string[]) => Promise<{ ok: true; rollback?: () => Promise<void> } | { ok: false; code: string; message: string; retainRig?: boolean }>) | undefined> {
    if (!this.deps.serviceOrchestrator || !this.deps.rigRepo) return undefined;

    // Parse and normalize via the canonical pod-aware codec/schema path
    let normalizedSpec: import("./types.js").RigSpec;
    let configuredProjectName: string | undefined;
    try {
      const { RigSpecCodec: PodCodec } = await import("./rigspec-codec.js");
      const { RigSpecSchema: PodSchema } = await import("./rigspec-schema.js");
      const raw = PodCodec.parse(rigSpecYaml);
      const validation = PodSchema.validate(raw);
      if (!validation.valid) return undefined;
      const rawServices = (raw as Record<string, unknown>)["services"];
      if (rawServices && typeof rawServices === "object") {
        const rawProjectName = (rawServices as Record<string, unknown>)["project_name"];
        if (typeof rawProjectName === "string") configuredProjectName = rawProjectName;
      }
      normalizedSpec = PodSchema.normalize(raw as Record<string, unknown>);
    } catch {
      return undefined;
    }

    if (!normalizedSpec.services || normalizedSpec.services.kind !== "compose") return undefined;

    const serviceOrch = this.deps.serviceOrchestrator;
    const rigRepo = this.deps.rigRepo;
    const services = normalizedSpec.services;

    return async (rigId: string, replacedRigIds: readonly string[] = []) => {
      // Persist services record for the now-created rig
      const { deriveComposeProjectName } = await import("./compose-project-name.js");
      const composeFile = nodePath.resolve(rigRoot, services.composeFile);
      // Rig IDs are stable and unique; sanitizing rig names can collapse distinct names.
      // Only these generations were archived by this instantiation transaction.
      const predecessors = replacedRigIds.flatMap(id => {
        const record = rigRepo.getServicesRecord(id);
        return record ? [{ id, projectName: record.projectName }] : [];
      });
      const predecessorProjects = new Set(predecessors.map(record => record.projectName));
      if (!configuredProjectName && predecessorProjects.size > 1) {
        const conflicts = predecessors.map(record => `${record.id}: ${record.projectName}`).join("; ");
        return { ok: false, code: "compose_project_conflict", message: `Replacement has multiple predecessor Compose projects (${conflicts}). Set services.project_name in the rig spec YAML to the project you intend to use, then re-run the same command. No services were started.` };
      }
      const inheritedProject = predecessorProjects.values().next().value as string | undefined;
      const projectName = configuredProjectName ?? inheritedProject ?? deriveComposeProjectName(rigId);
      const preservesPredecessor = predecessorProjects.has(projectName);
      const rollback = preservesPredecessor ? undefined : async () => {
        // A failed launch is rolled back regardless of the normal shutdown policy.
        // Never delete volumes or tear down an inherited predecessor project.
        const result = await serviceOrch.teardown(rigId, { policyOverride: "down" });
        if (!result.ok) throw new Error(result.error);
      };
      const persistedServices = { ...services, projectName };

      rigRepo.setServicesRecord(rigId, {
        kind: "compose",
        specJson: JSON.stringify(persistedServices),
        rigRoot,
        composeFile,
        projectName,
      });

      // Boot services — strict health gate before any agent launch
      const bootResult = await serviceOrch.boot(rigId);

      if (!bootResult.ok) {
        errors.push(`Service boot failed: ${bootResult.error}`);
        stages.push({
          stage: "service_boot",
          status: "failed",
          detail: { code: bootResult.code, error: bootResult.error, receipt: bootResult.receipt },
        });
        // Keep the cleanup handle until new-project rollback has succeeded.
        try {
          await rollback?.();
        } catch (error) {
          return { ok: false, code: "service_boot_failed", retainRig: true, message: `Service boot failed: ${bootResult.error}; service cleanup failed; rig ${rigId} retained for recovery: ${String(error)}` };
        }
        return { ok: false, code: "service_boot_failed", message: `Service boot failed: ${bootResult.error}${preservesPredecessor ? `; inherited Compose project ${projectName} retained. Compose up may have changed its runtime; inspect the project before retrying.` : ""}` };
      }

      stages.push({
        stage: "service_boot",
        status: "ok",
        detail: { receipt: bootResult.receipt, health: bootResult.health },
      });
      return { ok: true, rollback };
    };
  }

  private cwdPreflightFailure(run: { id: string }, stages: BootstrapStageResult[], warnings: string[], message: string): BootstrapResult {
    stages.push({ stage: "preflight", status: "blocked", detail: { code: "preflight_failed", errors: [message] } });
    this.deps.bootstrapRepo.updateRunStatus(run.id, "failed");
    return { runId: run.id, status: "failed", stages, errors: [message], warnings };
  }

  private resolveLegacyNodeCwds(spec: RigSpec, specRoot: string, cwdOverride?: string): RigSpec {
    return {
      ...spec,
      nodes: spec.nodes.map((node) => ({
        ...node,
        cwd: resolveLaunchCwd(node.cwd, specRoot, cwdOverride),
      })),
    };
  }
}
