import { physicalSessionName } from "./session-registry.js";
import { createHash } from "node:crypto";
import { workflowRunSummary } from "./workflow-run-title.js";
import { readWorkflowGuidance, type GuidanceInput } from "./workflow-guidance.js";
import type { ProofSubjectRead } from "./proof/judgments.js";
import { exceptionConfigurationSource, inspectExceptionReadiness, type ExceptionReadiness } from "./workflow-exception-readiness.js";
import { inspectGraph, recoverGraphOperation, reviseGraph } from "./workflow-reconciliation.js";
import { lifecycleObligations, requiredLifecycleSteps, type LifecycleObligation } from "./lifecycle-obligations.js";
// PL-004 Phase D: workflow runtime facade.
//
// Coordinates spec cache + validator + instance store + projector +
// trail log into the four high-level operations:
//   - validate(specPath)
//   - instantiate(specPath, rootObjective, createdBySession)
//   - project(...)  (delegates to projector)
//   - continue(instanceId)  (idempotent advance; v1 = read-only inspector)
//
// Pattern mirrors Phase B's ProjectClassifier facade shape.

import type Database from "better-sqlite3";
import type { WorkflowSpec } from "./workflow-types.js";
import type { EventBus } from "./event-bus.js";
import type { PersistedEvent } from "./types.js";
import type { QueueRepository } from "./queue-repository.js";
import {
  type CreateWorkflowInstanceInput,
  WorkflowInstanceStore,
  type WorkflowInstanceCounts,
  WorkflowInstanceError,
} from "./workflow-instance-store.js";
import { resolveExceptionRoute, type ExceptionRoute } from "./workflow-exception-router.js";
import type { WorkflowHumanDestination } from "./workflow-human-destination.js";
import { classifyGateTrip, WORKFLOW_EXCEPTION_TAG_ROWS, workflowExceptionTags } from "./workflow-exception.js";
import { isBlockerLive, isTerminalState, newQitemId } from "./queue-repository.js";
import { HUMAN_ALERT_TAG } from "./gateway/human-registry.js";
import type { WorkflowExceptionClass } from "./workflow-exception.js";
import {
  WorkflowProjector,
  WorkflowProjectorError,
  assertBoundWorkflowTarget,
  compileGate,
  nodeRuntimeOf,
  reconcileExplicitOwnerHarness,
  resolveDefaultOwner,
  withWorkflowContinuation,
  workflowWaitWakeMessage,
  type GateCompileResult,
  type ProjectStepInput,
  type ProjectStepResult,
  workflowHumanGateGuidance,
  readWorkflowProofSubject,
} from "./workflow-projector.js";
import { loadHostRegistry } from "./hosts/hosts-registry-reader.js";
import type { HostRegistryLookupFn } from "./workflow-validator.js";
import { WorkflowSpecCache, WorkflowSpecError, bindRowToRig } from "./workflow-spec-cache.js";
import { WorkflowStepTrailLog } from "./workflow-step-trail-log.js";
import {
  type SeatLivenessCheckFn,
  type ValidationResult,
  WorkflowValidator,
} from "./workflow-validator.js";
import type { WatchdogJobsRepository } from "./watchdog-jobs-repository.js";
import { disarmAllWorkflowKeepalives, disarmWorkflowKeepalive, ensureWorkflowKeepaliveArmed } from "./workflow-keepalive-arming.js";
import { evaluateStepDeadline, type WorkflowDeadlineVerdict } from "./workflow-deadline.js";
import {
  resolveWorkflowRigId,
  rigDeclaresRole,
  rigMemberExists,
  roleResolutionContext,
  tryResolveRoleByCapability,
} from "./workflow-role-context.js";
import { isHumanSeatSession } from "@openrig/work-rules/human-route-enforcer";
import { parseSessionName } from "./session-name.js";
import type {
  WorkflowFailureOccurrence,
  WorkflowInstance,
  WorkflowSpecRow,
  WorkflowStepSpec,
  WorkflowStepTrailEntry,
} from "./workflow-types.js";
import { lifecycleScope, normalizeWorkflowScope, packetScopeTags, type WorkflowScope } from "./workflow-scope.js";
import {
  isRequestCorrection,
  isWorkflowOperationRefusal,
  reportWorkflowOperationRefusal,
  withRefusalAnswer,
  type WorkflowRefusalAnswer,
} from "./workflow-refusal-notice.js";
import { compileProjectLifecycle, type LifecycleCompilation } from "./project-lifecycle-compiler.js";

export interface WorkflowRuntimeDeps {
  guidanceLibrary?: GuidanceInput["library"];
  db: Database.Database;
  eventBus: EventBus;
  queueRepo: QueueRepository;
  now?: () => Date;
  /**
   * OPR.0.4.6.WF1 FR-3: when supplied, instantiate + handoff
   * projections auto-arm the per-instance workflow-keepalive watchdog
   * job INSIDE the scribe transaction, and terminal exits disarm it.
   * Optional so tests / embedders without the watchdog subsystem keep
   * working; startup wires the real repository.
   */
  watchdogJobsRepo?: WatchdogJobsRepository;
  /**
   * OPR.0.4.6.WF5 FR-2: the maturity-dial inputs (injected at startup —
   * the projector never reads config itself). hostDefault is read LIVE
   * per exception; absent = the orchestrator-first engine default with
   * registered-human selection when no agent route resolves.
   */
  exceptionDial?: {
    hostDefault: () => "orchestrator" | "human_only" | null;
    humanFallbackSeat: WorkflowHumanDestination;
  };
}

export interface InstantiateInput {
  specPath: string;
  rootObjective: string;
  /** Stable identity for an ordinary start; omitted starts remain independent. */
  operationKey?: string;
  runTitle?: string;
  createdBySession: string;
  /**
   * Override default entry-step owner. v1 falls back to spec
   * preferred_targets[0] for the entry step's role.
   */
  entryOwnerSession?: string;
  /**
   * OPR.0.4.6.FAC1 (AC-1): the rig this instance binds to. Overrides
   * the spec's `target.rig` DEFAULT; the effective binding
   * (`targetRig ?? spec.target.rig ?? null`) persists as
   * `WorkflowInstance.boundRig` and scopes role-capability resolution.
   * Absent AND no spec default = unbound (today's behavior).
   */
  targetRig?: string;
  targetPod?: string;
  /**
   * The project / mission / slice (and free-form tags) this instance works
   * for. Normalized here (a reserved or contradicting tag throws
   * WorkflowScopeError before any write), stored on the instance, and stamped
   * on every packet it creates. A lifecycle instance takes project and mission
   * from its compiled identity instead.
   */
  scope?: Pick<WorkflowScope, "project" | "mission" | "slice" | "tags">;
  lifecycle?: {
    operationKey: string;
    compiledInputDigest: string;
    binding: Record<string, unknown>;
  };
  /** Internal generated input from compileLifecycle; never accepted from a client. */
  compiledLifecycle?: LifecycleCompilation;
}

export interface InstantiateResult {
  instance: WorkflowInstance;
  spec: WorkflowSpecRow;
  entryQitemId: string;
  entryOwnerSession: string;
  /**
   * OPR.0.4.6.FAC1 (arch ruling 2026-07-07, target-rig zero-regression):
   * loud instantiate-time advisories. Non-fatal notices the operator MUST
   * see. TWO producers into this one list: (1) the spec-default degrade —
   * when a spec's `target.rig` DEFAULT (provenance = spec author's hint,
   * not an operator `--rig` demand) names an unregistered rig, the
   * instance degrades to UNBOUND (routes via preferred_targets,
   * byte-identical pre-FAC-1) with an advisory here rather than a
   * hard-fail; (2) the OPR.0.4.6.FAC3 member-exists probe — a declared
   * preferred_target naming a registered rig but a nonexistent member.
   * Always present (empty when nothing to say); route + CLI surface it
   * loudly.
   */
  advisories: string[];
  replayed?: boolean;
}

export class WorkflowRuntime {
  readonly specCache: WorkflowSpecCache;
  readonly instanceStore: WorkflowInstanceStore;
  readonly trailLog: WorkflowStepTrailLog;
  readonly validator: WorkflowValidator;
  readonly projector: WorkflowProjector;

  private readonly guidanceLibrary?: GuidanceInput["library"];
  private readonly db: Database.Database;
  private readonly eventBus: EventBus;
  private readonly queueRepo: QueueRepository;
  private readonly now: () => Date;
  private readonly watchdogJobsRepo: WatchdogJobsRepository | undefined;
  private readonly exceptionDial?: WorkflowRuntimeDeps["exceptionDial"];

  constructor(deps: WorkflowRuntimeDeps) {
    this.guidanceLibrary = deps.guidanceLibrary;
    this.db = deps.db;
    this.eventBus = deps.eventBus;
    this.queueRepo = deps.queueRepo;
    this.now = deps.now ?? (() => new Date());
    this.watchdogJobsRepo = deps.watchdogJobsRepo;
    this.exceptionDial = deps.exceptionDial;
    this.specCache = new WorkflowSpecCache(this.db, this.now);
    this.instanceStore = new WorkflowInstanceStore(this.db, this.now);
    this.trailLog = new WorkflowStepTrailLog(this.db);
    this.validator = new WorkflowValidator();
    this.projector = new WorkflowProjector(
      this.db,
      this.eventBus,
      this.queueRepo,
      this.instanceStore,
      this.trailLog,
      this.specCache,
      this.now,
      this.watchdogJobsRepo,
      deps.exceptionDial,
      deps.guidanceLibrary,
    );
    this.queueRepo.attachWorkflowGuidance(packetId => {
      const packet = this.queueRepo.getById(packetId);
      const instanceId = packet?.tags?.find(tag => tag.startsWith("instance:"))?.slice(9);
      if (!instanceId) return [];
      const guidance = this.guidance(instanceId, {packetId});
      return guidance.state === "unselected" ? [] : guidance.lines;
    });
  }

  inspectGraph(instanceId: string) { return inspectGraph(this.db, instanceId); }
  recoverOperation(key: string) { return recoverGraphOperation(this.db, key); }
  /** Applies an inspected revision, then wakes each step it projected, after commit, as ordinary projection does. */
  async reviseGraph(input: Parameters<typeof reviseGraph>[2]) {
    const result = await this.reportingRefusal({
      operation: "revise",
      instanceId: input.instanceId,
      attempted: `rig workflow revise ${input.instanceId} --apply (operation key ${input.operationKey}) by ${input.actorSession}, reason: ${input.reason}`,
      actorSession: input.actorSession,
    }, (known) => reviseGraph(this.db, this.eventBus, input, this.projector, known));
    for (const packet of result.projected) {
      await this.queueRepo.deliverWakeForSuccessor(packet.qitemId, packet.owner, packet.nudge, input.actorSession);
    }
    return result;
  }

  compileLifecycle(missionPath: string, operationKey?: string): LifecycleCompilation & { exceptionReadiness?: ExceptionReadiness } {
    const compiled = compileProjectLifecycle({ missionPath, operationKey });
    return { ...compiled, ...(compiled.workflowSpec ? { exceptionReadiness: this.readExceptionReadiness(compiled.workflowSpec,
      exceptionConfigurationSource(compiled.sources.find(s => s.kind === "mission")!.path, compiled.graphSource)) } : {}) };
  }

  private readExceptionReadiness(spec: WorkflowSpec, source: string, boundRig?: string | null, instanceId?: string, boundPod?: string | null) {
    return inspectExceptionReadiness({ db: this.db, spec, source, boundRig, instanceId, boundPod,
      hostDefault: () => this.exceptionDial?.hostDefault() ?? null, humanFallbackSeat: this.exceptionDial?.humanFallbackSeat });
  }

  guidance(instanceId: string, options: Pick<GuidanceInput, "packetId" | "component" | "full"> = {}) {
    const instance = this.instanceStore.getByIdOrThrow(instanceId);
    const spec = this.specCache.getForInstance(instance)?.spec;
    const packetId = options.packetId ?? (instance.currentFrontier.length === 1 ? instance.currentFrontier[0] : undefined);
    if (packetId && !instance.currentFrontier.includes(packetId)) throw new WorkflowProjectorError("packet_not_on_frontier", "Guidance needs a current frontier packet; inspect workflow show first.");
    const packet = packetId ? this.queueRepo.getById(packetId) : null;
    const stepId = packetId ? this.instanceStore.getFrontierBinding(instanceId, packetId)?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null) : null;
    return readWorkflowGuidance({instanceId, contextRefs: spec?.context_refs, binding: instance.lifecycleBinding,
      stepId: stepId ?? undefined, ownerSession: packet?.destinationSession, library: this.guidanceLibrary, ...options, packetId});
  }

  exceptionReadiness(instanceId: string): ExceptionReadiness | null {
    const instance = this.instanceStore.getByIdOrThrow(instanceId);
    const row = this.specCache.getForInstance(instance);
    if (!row) return null;
    return this.readExceptionReadiness(row.spec, exceptionConfigurationSource(row.sourcePath,
      instance.lifecycleBinding?.graphSource as LifecycleCompilation["graphSource"] | undefined), instance.boundRig, instanceId, instance.boundPod);
  }

  exceptionObligations(instanceId: string) {
    return (this.db.prepare(`SELECT qitem_id FROM queue_items WHERE ${WORKFLOW_EXCEPTION_TAG_ROWS} AND json_valid(tags)
      AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'workflow-exception')
      AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?) ORDER BY ts_created, qitem_id`)
      .all(`instance:${instanceId}`) as Array<{ qitem_id: string }>).map(row => {
        const q = this.queueRepo.getById(row.qitem_id)!;
        return { qitemId: q.qitemId, ownerSession: q.destinationSession, state: q.state,
          evidenceRef: q.evidenceRef, tags: q.tags, handedOffFrom: q.handedOffFrom,
          inspectCommand: "rig queue show " + q.qitemId + " --full --json" };
      });
  }

  async instantiateLifecycle(input: {
    missionPath: string;
    operationKey: string;
    rootObjective: string;
    createdBySession: string;
    entryOwnerSession?: string;
    targetRig?: string;
  }): Promise<InstantiateResult & { compilation: LifecycleCompilation }> {
    const prior = this.recoverOperation(input.operationKey);
    if (prior && prior.kind !== "instantiate") {
      throw new WorkflowProjectorError("lifecycle_operation_conflict", "A different operation already used this key; inspect workflow operation before choosing a new creation key.");
    }
    const compilation = this.compileLifecycle(input.missionPath, input.operationKey);
    if (!compilation.eligible || !compilation.workflowSpec) {
      throw new WorkflowProjectorError(
        "lifecycle_not_eligible",
        "compiled lifecycle is inspectable but not eligible for instantiation",
        { missionPath: input.missionPath, unknowns: compilation.unknowns },
      );
    }
    const result = await this.instantiate({
      specPath: input.missionPath,
      rootObjective: input.rootObjective,
      createdBySession: input.createdBySession,
      entryOwnerSession: input.entryOwnerSession,
      targetRig: input.targetRig,
      compiledLifecycle: compilation,
      lifecycle: {
        operationKey: input.operationKey,
        compiledInputDigest: compilation.compiledInputDigest,
        binding: {
          identity: compilation.identity,
          sources: compilation.sources,
          dependencies: compilation.dependencies,
          graphSource: compilation.graphSource,
          initialInputDigest: compilation.compiledInputDigest,
        },
      },
    });
    return { ...result, compilation };
  }

  /**
   * OPR.0.4.6.WF5 FR-2: resolve the maturity dial for a CACHED spec —
   * the class-(b) detection paths (sweep/keepalive) call this through
   * the startup-injected closure. null = spec not cached (the caller's
   * registered-human selection applies). Uses the SAME preferred_targets[0]
   * string-pick as step-owner resolution (arch Seam-A uniformity).
   */
  resolveExceptionRouteFor(
    workflowName: string,
    workflowVersion: string,
    exceptionClass: WorkflowExceptionClass,
    /** OPR.0.4.6.FAC1 (arch Q3): the instance's bound rig — dial
     *  position 3 (orchestrator-role) then resolves capability-aware
     *  on that rig when the role declares no preferred_targets.
     *  Absent/null = the shipped fleet-blind string-pick only. */
    boundRig?: string | null,
    /** #2607: the instance the exception is about. Its route comes from the spec it runs, which another file's
     *  expansion of the same id and version can't move; without one, the cached row for the id and version. */
    instanceId?: string,
  ): ExceptionRoute | null {
    const instance = instanceId ? this.instanceStore.getById(instanceId) : null;
    const rig = instance ? instance.boundRig : boundRig ?? null;
    const stored = instance ? null : this.specCache.getByNameVersion(workflowName, workflowVersion);
    const specRow = instance ? this.specCache.getForInstance(instance) : stored ? bindRowToRig(stored, rig) : null;
    if (!specRow) return null;
    const spec = specRow.spec;
    const roleCtx = roleResolutionContext(this.db, rig, instance?.boundPod);
    return resolveExceptionRoute({
      exceptionClass,
      spec,
      hostDialDefault: this.exceptionDial?.hostDefault() ?? null,
      resolveRoleTarget: (role) =>
        spec.roles?.[role]?.preferred_targets?.[0] ??
        tryResolveRoleByCapability(roleCtx, role),
      humanFallbackSeat: this.exceptionDial?.humanFallbackSeat,
    });
  }

  /**
   * OPR.0.4.6.WF2 FR-3: the production host-registry probe for the
   * validator — built on the daemon hosts-registry reader (read-only
   * twin of the CLI registry). An unreadable/missing registry reports
   * every id as unregistered with an empty id list (fail-loud at the
   * validator's host_not_registered issue, never a silent pass).
   */
  private hostRegistryLookup: HostRegistryLookupFn = (hostId: string) => {
    const loaded = loadHostRegistry();
    if (!loaded.ok) return { registered: false, registeredIds: [] };
    const ids = loaded.registry.hosts.map((h) => h.id);
    return { registered: ids.includes(hostId), registeredIds: ids };
  };

  /** P19 A4 (finding graduated): the runtime OWNS the default liveness probe —
   *  the hostRegistryLookup sibling precedent. A preferred target is live iff a
   *  session with that exact name is currently `running` in this daemon's DB.
   *  Callers may still inject a custom check (tests, remote-aware futures). */
  private seatLivenessCheck: SeatLivenessCheckFn = (sessionRef: string) => {
    // ADVISORY-NEVER-THROW (the member-advisory precedent): a partial-schema DB
    // (bare fixtures without the sessions table) means the probe cannot vouch
    // EITHER way — report alive so no warning fires, and never let an advisory
    // path fail validate/instantiate.
    try {
      sessionRef = physicalSessionName(this.db, sessionRef);
      const row = this.db
        .prepare(
          `SELECT s.status AS status FROM sessions s WHERE s.session_name = ? ORDER BY s.created_at DESC LIMIT 1`,
        )
        .get(sessionRef) as { status: string } | undefined;
      if (!row) return { alive: false, reason: "no_session_with_this_name" };
      return row.status === "running" ? { alive: true } : { alive: false, reason: `session_status_${row.status}` };
    } catch {
      return { alive: true };
    }
  };

  validate(specPath: string, seatLivenessCheck?: SeatLivenessCheckFn): ValidationResult & { exceptionReadiness: ExceptionReadiness } {
    const read = this.specCache.readFromDisk(specPath); // #2726: in memory, never written to workflow_specs
    return { ...this.validator.validate(read.spec, seatLivenessCheck ?? this.seatLivenessCheck, this.hostRegistryLookup),
      exceptionReadiness: this.readExceptionReadiness(read.spec, exceptionConfigurationSource(read.sourcePath)) };
  }

  /**
   * Create a workflow instance + first-step qitem. The entry qitem is
   * created in the same transaction as the instance row; subscribers
   * see the workflow.instantiated + queue.created events together.
   */
  async instantiate(input: InstantiateInput): Promise<InstantiateResult> {
    const operationKey = input.operationKey;
    if (operationKey !== undefined && !operationKey.trim()) {
      throw new WorkflowProjectorError("workflow_start_key_invalid", "operation key must be nonempty");
    }
    const requestDigest = operationKey === undefined ? null : createHash("sha256").update(JSON.stringify({
      specPath: input.specPath, rootObjective: input.rootObjective, createdBySession: input.createdBySession,
      entryOwnerSession: input.entryOwnerSession ?? null, targetRig: input.targetRig ?? null, targetPod: input.targetPod ?? null,
      scope: normalizeWorkflowScope(input.scope ?? {}),
    })).digest("hex");
    if (operationKey !== undefined) {
      const prior = this.recoverOperation(operationKey);
      if (prior) {
        if (prior.kind !== "ordinary-instantiate" || prior.receipt.requestDigest !== requestDigest) {
          throw new WorkflowProjectorError("workflow_start_conflict", `Operation key ${operationKey} already records a different operation. Inspect rig workflow operation before retrying.`);
        }
        const entryQitemId = prior.receipt.entryQitemId as string;
        const entryPacket = this.queueRepo.getById(entryQitemId);
        const spec = this.specCache.getForInstance(prior.instance);
        if (!entryPacket || !spec) throw new WorkflowProjectorError("workflow_start_indeterminate", `Operation ${operationKey} is recorded but its entry packet or spec is unavailable.`);
        return { instance: prior.instance, spec, entryQitemId, entryOwnerSession: entryPacket.destinationSession,
          advisories: this.packetDestinationAdvisories([entryQitemId]), replayed: true };
      }
    }
    // Replay/conflict classification must precede every cache or queue write.
    // The operation key is the durable outer identity; an exact replay reads
    // the already-cached spec and entry row, while changed bytes refuse with
    // zero mutation.
    if (input.lifecycle) {
      if (!input.lifecycle.operationKey || !input.lifecycle.compiledInputDigest) {
        throw new WorkflowProjectorError(
          "lifecycle_identity_invalid",
          "lifecycle instantiation requires non-empty operationKey and compiledInputDigest",
        );
      }
      const existing = this.instanceStore.getByLifecycleOperationKey(input.lifecycle.operationKey);
      if (existing) {
        if ((existing.lifecycleBinding?.initialInputDigest ?? existing.compiledInputDigest) !== input.lifecycle.compiledInputDigest) {
          throw new WorkflowProjectorError(
            "lifecycle_operation_conflict",
            `lifecycle operation key ${input.lifecycle.operationKey} already binds different compiled input bytes`,
            {
              operationKey: input.lifecycle.operationKey,
              expectedDigest: existing.lifecycleBinding?.initialInputDigest ?? existing.compiledInputDigest,
              attemptedDigest: input.lifecycle.compiledInputDigest,
              instanceId: existing.instanceId,
            },
          );
        }
        const spec = this.specCache.getForInstance(existing);
        const entryQitemId = typeof existing.lifecycleBinding?.entryQitemId === "string"
          ? existing.lifecycleBinding.entryQitemId
          : null;
        const entryPacket = entryQitemId ? this.queueRepo.getById(entryQitemId) : null;
        if (!spec || !entryQitemId || !entryPacket) {
          throw new WorkflowProjectorError(
            "lifecycle_replay_indeterminate",
            `lifecycle operation ${input.lifecycle.operationKey} exists but its cached spec or entry packet cannot be resolved`,
            { operationKey: input.lifecycle.operationKey, instanceId: existing.instanceId, entryQitemId },
          );
        }
        return {
          instance: existing,
          spec,
          entryQitemId,
          entryOwnerSession: entryPacket.destinationSession,
          advisories: this.packetDestinationAdvisories([entryQitemId]),
          replayed: true,
        };
      }
    }
    const scope = input.compiledLifecycle
      ? lifecycleScope(input.compiledLifecycle.identity, input.compiledLifecycle.sliceDirs)
      : normalizeWorkflowScope(input.scope ?? {});
    // OPR.0.3.3.04.1 (AC-3 reachability): a fresh operator runs
    // `workflow instantiate <discovered-name>` (e.g. `conveyor`), not a hidden
    // file path. Resolve the identifier against the seeded spec cache BY NAME
    // first (using the cache's already-resolved stored sourcePath), falling back
    // to treating it as a literal sourcePath only when no named spec matches (an
    // operator-authored spec at an explicit path). Before this, instantiate fed
    // the bare name straight to readThrough -> spec_file_missing.
    const resolvedSpecPath = this.specCache.resolveSourcePathByName(input.specPath) ?? input.specPath;
    const generatedSpec = input.compiledLifecycle?.workflowSpec;
    // #2607: the file this run starts from. A cached row can name another file with the same bytes, so the run keeps
    // this path, not the row's.
    const specSource = generatedSpec
      ? input.compiledLifecycle!.sources.find((source) => source.kind === "mission")?.path ?? resolvedSpecPath
      : resolvedSpecPath;
    let specRow = generatedSpec
      ? this.specCache.putGenerated(generatedSpec, specSource, input.compiledLifecycle!.compiledInputDigest)
      : this.specCache.readThrough(specSource);
    const validation = this.validator.validate(specRow.spec, this.seatLivenessCheck, this.hostRegistryLookup);
    if (!validation.ok) {
      throw new WorkflowProjectorError(
        "spec_invalid",
        `cannot instantiate: spec ${specRow.name}@${specRow.version} has ${validation.issues.filter((i) => i.severity === "error").length} validation error(s); run validate to inspect`,
        { specPath: input.specPath, issues: validation.issues },
      );
    }
    const entryStep = specRow.spec.steps[0];
    if (!entryStep) {
      throw new WorkflowProjectorError(
        "spec_no_steps",
        `cannot instantiate: spec ${specRow.name}@${specRow.version} has no steps[]`,
        { specPath: input.specPath },
      );
    }


    // OPR.0.4.6.WF2 FR-3: THE v1 execution boundary (the slice-11
    // pattern). A REMOTE host pin is legal LANGUAGE (it validated
    // above) but fails loud HERE — the queue is local-only until MH-3
    // (cross-host queue routing); minting a qitem into a queue that
    // cannot route it, or silently running the step locally, are both
    // forbidden. Checked for EVERY step at instantiate (the earliest
    // knowable moment — a mid-run surprise would strand the instance).
    for (const step of specRow.spec.steps) {
      if (step.host && step.host !== "local") {
        throw new WorkflowProjectorError(
          "host_pin_remote_unsupported",
          `cannot instantiate: step "${step.id}" pins host "${step.host}". Remote-step execution requires MH-3 (cross-host queue routing), which has not shipped — the queue is local-only today. Workaround: run that step's seat on this host (host: local, or drop the pin), or wait for MH-3.`,
          { specPath: input.specPath, stepId: step.id, host: step.host, boundary: "MH-3" },
        );
      }
    }

    // OPR.0.4.6.FAC1 (AC-1) + arch ruling 2026-07-07 (target-rig
    // zero-regression, "Option A refined by PROVENANCE"): resolve the
    // instance's rig binding by SPLITTING on the provenance of the rig
    // name, because the two sources carry different intent:
    //
    //   - Operator `input.targetRig` (explicit `--rig X`) is AUTHORITATIVE:
    //     an explicit instantiation demand. Unknown X → `bound_rig_unknown`
    //     HARD-FAIL, loud, before any mutation (unchanged built behavior).
    //   - Spec-default `spec.target.rig` is ADVISORY: the spec author's
    //     default HINT, authored under the pre-FAC-1 regime where the field
    //     was IGNORED at runtime (display-only). Unknown → DEGRADE to
    //     UNBOUND + a LOUD advisory (not silent, not a hard-fail). This
    //     preserves AC-1 zero-regression for shipped/example specs (e.g.
    //     `conveyor` declares `target.rig: conveyor` AND routes every step
    //     via preferred_targets — degrading to unbound routes exactly as
    //     pre-FAC-1). A spec that genuinely needs a bound rig still fails
    //     loudly, per-step, at the right granularity (entry →
    //     `entry_owner_unresolved` at instantiate; later role-only step →
    //     `next_owner_unresolved` at projection). Nothing degrades to
    //     silence — it degrades to per-step honest failure with a heads-up.
    //   - Neither set → unbound (byte-identical today's behavior).
    //
    // name→id re-resolves fresh at each later resolution site, so a rig
    // vanishing mid-run fails loud there (WF-5 catches it).
    const registeredRigNames = (): string[] =>
      (this.db.prepare(`SELECT DISTINCT name FROM rigs ORDER BY name`).all() as Array<{ name: string }>).map(
        (r) => r.name,
      );
    const rigIsRegistered = (name: string): boolean =>
      this.db.prepare(`SELECT id FROM rigs WHERE name = ? LIMIT 1`).get(name) !== undefined;

    const advisories: string[] = [];
    let boundRig: string | null;
    if (input.targetRig != null) {
      // AUTHORITATIVE path: honor the operator's explicit demand or fail loud.
      if (!rigIsRegistered(input.targetRig)) {
        const registered = registeredRigNames();
        throw new WorkflowProjectorError(
          "bound_rig_unknown",
          `cannot instantiate: target rig "${input.targetRig}" is not a registered rig on this daemon. Registered rigs: ${
            registered.length > 0 ? registered.join(", ") : "(none)"
          }. Check \`rig ps\`, create/import the rig first, or instantiate with a different --rig.`,
          { specPath: input.specPath, targetRig: input.targetRig, registeredRigs: registered },
        );
      }
      boundRig = input.targetRig;
    } else if (specRow.spec.target?.rig != null) {
      // ADVISORY path: the spec author's DEFAULT hint. Unknown → degrade
      // to unbound with a loud advisory (never a hard-fail on a default).
      const specDefaultRig = specRow.spec.target.rig;
      if (!rigIsRegistered(specDefaultRig)) {
        const registered = registeredRigNames();
        boundRig = null;
        advisories.push(
          `workflow spec default target.rig "${specDefaultRig}" is not a registered rig on this daemon — instantiating UNBOUND. ` +
            `Steps route via their declared preferred_targets; any role-only step (no preferred_targets) will fail per-role at the right time ` +
            `(entry at instantiate, later steps at projection). Pass --rig <name> to bind explicitly. ` +
            `Registered rigs: ${registered.length > 0 ? registered.join(", ") : "(none)"}.`,
        );
      } else {
        boundRig = specDefaultRig;
      }
    } else {
      boundRig = null;
    }

    // `member@{rig}` in preferred_targets resolves against the bound rig.
    // The instance row stores that binding, so every later read of this
    // instance's spec expands the same way. With no bound rig the target
    // stays literal and is handled at the hop that selects it.
    const boundPod = input.targetPod ?? null;
    if (boundPod !== null) {
      if (!boundRig || !boundPod.trim()) {
        throw new WorkflowProjectorError("bound_pod_invalid", "A valid --pod requires a bound rig.", { targetPod: boundPod, boundRig });
      }
      const boundRigId = resolveWorkflowRigId(this.db, boundRig);
      const pod = boundRigId
        ? this.db.prepare(`SELECT id FROM pods WHERE rig_id = ? AND namespace = ?`).get(boundRigId, boundPod)
        : undefined;
      if (!pod) throw new WorkflowProjectorError("bound_pod_unknown", `Pod '${boundPod}' is not registered on rig '${boundRig}'.`, { targetPod: boundPod, boundRig });
    }
    specRow = bindRowToRig(specRow, boundRig, boundPod);

    // OPR.0.4.6.WF2 FR-2: static harness-pin reconciliation for EVERY
    // pinned step at instantiate (the earliest knowable moment against
    // current inventory); projection re-checks at each route (runtimes
    // can change mid-flight).
    //
    // OPR.0.4.6.FAC1 (ARCH Q2 = GUARD B1, binding): this eager loop
    // does NO live role resolution and RECORDS NOTHING. It keeps the
    // shipped harness/preferred-target reconciliation for steps whose
    // role DECLARES targets (spec-only facts — sound to check now); a
    // BOUND instance's role-only step (zero declared targets) is
    // deliberately SKIPPED here — a factory rig warms up, and that
    // step's liveness is its own projection-time concern where
    // loud-with-candidates + WF-5 own the failure. The structural
    // zero-role-coverage check below is the only instantiate-time
    // hard-fail for role-only steps. Unbound specs keep today's
    // behavior byte-identically (a pinned no-target step still fails
    // "(none declared)" at instantiate — nothing could ever resolve it).
    const runtimeOf = (session: string) => nodeRuntimeOf(this.db, session);
    const declaredTargetsOf = (roleName: string): number =>
      (specRow.spec.roles?.[roleName]?.preferred_targets ?? []).length;
    const targetsAwaitPod = (roleName: string): boolean => {
      const targets = specRow.spec.roles?.[roleName]?.preferred_targets ?? [];
      return boundPod === null && targets.length > 0 && targets.every((target) => target.startsWith("{pod}-"));
    };
    for (const step of specRow.spec.steps) {
      if (step.harness) {
        // rev1-r2 blocker fix: gated steps are NOT excluded — a pinned
        // gated step reconciles through its gate compile (human gates
        // resolve the step owner pin-aware; handler gates match the pin
        // against the handler role's targets). Both throw
        // harness_pin_unsatisfied when no candidate matches.
        if (step.gate) {
          const gateIsHuman = isHumanSeatSession(step.gate.target);
          const gateRoleTargets = gateIsHuman
            ? declaredTargetsOf(step.actor_role)
            : declaredTargetsOf(step.gate.target);
          const gateRole = gateIsHuman ? step.actor_role : step.gate.target;
          if (targetsAwaitPod(gateRole)) continue;
          if (boundRig !== null && gateRoleTargets === 0) continue; // role-only on a bound rig: projection resolves
          compileGate(specRow.spec, step, runtimeOf);
        } else if (!(step === entryStep && input.entryOwnerSession)) {
          if (targetsAwaitPod(step.actor_role)) continue;
          if (boundRig !== null && declaredTargetsOf(step.actor_role) === 0) continue;
          resolveDefaultOwner(specRow.spec, step, runtimeOf);
        }
      }
    }

    // OPR.0.4.6.FAC1 (ARCH Q2): the STRUCTURAL role-coverage check for
    // a BOUND instance — hard-fail ONLY when a step's role (or a
    // handler-gate's target role) with zero declared preferred_targets
    // is declared by ZERO seats on the bound rig, at ANY lifecycle
    // state. Existence, not liveness: catches typos and missing role
    // attributes at instantiate WITHOUT eager live resolution. The
    // entry step is included — it resolves live below anyway, but a
    // structural miss reads better as this named error.
    if (boundRig !== null) {
      for (const step of specRow.spec.steps) {
        const rolesToCover: string[] = [];
        if (declaredTargetsOf(step.actor_role) === 0 && !(step === entryStep && !step.gate && input.entryOwnerSession)) rolesToCover.push(step.actor_role);
        if (step.gate && !isHumanSeatSession(step.gate.target) && declaredTargetsOf(step.gate.target) === 0) {
          rolesToCover.push(step.gate.target);
        }
        for (const roleName of rolesToCover) {
          if (!rigDeclaresRole(this.db, boundRig, roleName, boundPod)) {
            throw new WorkflowProjectorError(
              "bound_rig_role_uncovered",
              `cannot instantiate: step "${step.id}" needs role "${roleName}" but no seat on rig "${boundRig}"${boundPod ? ` in pod "${boundPod}"` : ""} declares it. Add a member with that role or declare preferred_targets. A stopped seat is sufficient; liveness is checked at projection.`,
              { specPath: input.specPath, stepId: step.id, role: roleName, boundRig, ...(boundPod ? { boundPod } : {}) },
            );
          }
        }
      }
    }

    // OPR.0.4.6.FAC3 (FR-5): the member-exists instantiate ADVISORY —
    // catch a mis-routed destination (a typo'd/stale member on a rig
    // this daemon DOES know) loudly at the earliest knowable moment,
    // never silently orphaned. ADVISORY-NEVER-DENY: instantiate always
    // proceeds, and the queue transport gate stays rig-exists-only —
    // hardening it to member-exists would gate EVERY queue write and
    // break legitimate non-managed destinations (adopted seats, human
    // seats, MH-3-forwarded items). A read-only pre-txn pass over
    // spec-declared targets; sync SQL only.
    //
    // Scope = roles REFERENCED BY STEPS (actor_role + a handler gate's
    // target role — the same reference set the structural coverage
    // check above walks): the advisory must name a declaring step, and
    // an unreferenced role's targets never route. Skip order per the
    // queue-gate archetype: human-seat classifier BEFORE parse (the
    // identical predicate the transport uses) → non-canonical
    // (raw/adopted destinations are legitimate; the inventory cannot
    // vouch for them) → unregistered rig (the actual packet's destination
    // status is returned after recording below) → member probe
    // (existence at ANY lifecycle state/kind; liveness is projection's
    // business). ONE aggregated advisory per unique unknown target,
    // naming every declaring step/role pair.
    {
      const unknownTargets = new Map<
        string,
        { rig: string; declaredBy: Array<{ stepId: string; role: string }> }
      >();
      const seenPairs = new Set<string>();
      const probeRoleTargets = (roleName: string, stepId: string): void => {
        for (const target of specRow.spec.roles?.[roleName]?.preferred_targets ?? []) {
          if (isHumanSeatSession(target)) continue;
          const parsed = parseSessionName(target);
          if (parsed.kind !== "canonical") continue;
          if (!rigIsRegistered(parsed.rig)) continue;
          let memberExists: boolean;
          try {
            memberExists = rigMemberExists(this.db, parsed.rig, target);
          } catch {
            // ADVISORY-NEVER-THROW (VM-caught, run-1): the probe rides the
            // full inventory projection, which can error on a
            // partial-schema DB (e.g. a test fixture without the snapshots
            // table). A probe error means the inventory cannot vouch
            // EITHER way — skip silently; an advisory path must never be
            // able to fail the instantiate.
            continue;
          }
          if (memberExists) continue;
          const pairKey = JSON.stringify([target, stepId, roleName]);
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);
          const entry = unknownTargets.get(target) ?? { rig: parsed.rig, declaredBy: [] };
          entry.declaredBy.push({ stepId, role: roleName });
          unknownTargets.set(target, entry);
        }
      };
      for (const step of specRow.spec.steps) {
        probeRoleTargets(step.actor_role, step.id);
        if (step.gate && !isHumanSeatSession(step.gate.target)) {
          probeRoleTargets(step.gate.target, step.id);
        }
      }
      for (const [target, { rig, declaredBy }] of unknownTargets) {
        const declares = declaredBy
          .map((d) => `step "${d.stepId}" (role "${d.role}")`)
          .join(", ");
        advisories.push(
          `preferred target "${target}" names rig "${rig}" (registered) but NO member of that rig has this coordinate — declared by ${declares}. ` +
            `Work routed there will not be claimed; it will surface as a stuck exception. ` +
            `Check the member name against \`rig ps\`, or add the member to rig "${rig}".`,
        );
      }
    }

    // OPR.0.4.6.WF2 FR-5: a gated ENTRY step compiles to the gate item
    // (human-routed or handler-routed) and the instance parks waiting
    // from birth — same socket as a mid-flow gate.
    // OPR.0.4.6.FAC1 (ARCH Q2/call-site row 3): the ENTRY step gets
    // FULL live resolution at instantiate and is RECORDED — the entry
    // packet is actually created now (the first routing decision), so
    // this is resolve-once, not eager pre-resolution. A tier-3 failure
    // here re-throws under the entry error code, candidates preserved.
    const entryRoleCtx = roleResolutionContext(this.db, boundRig, boundPod);
    let entryGate: GateCompileResult | null;
    let entryOwner: string | null;
    try {
      entryGate = entryStep.gate
        ? compileGate(specRow.spec, entryStep, runtimeOf, entryRoleCtx)
        : null;
      if (entryGate) {
        entryOwner = entryGate.destinationSession;
      } else if (input.entryOwnerSession) {
        reconcileExplicitOwnerHarness(entryStep, input.entryOwnerSession, runtimeOf);
        entryOwner = input.entryOwnerSession;
      } else {
        entryOwner = resolveDefaultOwner(specRow.spec, entryStep, runtimeOf, entryRoleCtx);
      }
    } catch (err) {
      if (err instanceof WorkflowProjectorError && err.code === "next_owner_unresolved") {
        // entry_owner_unresolved SPEAKS CANDIDATES: same structured
        // details, the entry site's error-code contract preserved.
        throw new WorkflowProjectorError(
          "entry_owner_unresolved",
          `cannot instantiate: ${err.message}`,
          { specPath: input.specPath, entryStepId: entryStep.id, entryRole: entryStep.actor_role, ...(err.details ?? {}) },
        );
      }
      throw err;
    }
    if (!entryOwner) {
      throw new WorkflowProjectorError(
        "entry_owner_unresolved",
        `cannot instantiate: entry step "${entryStep.id}" (role "${entryStep.actor_role}") has no preferred_targets and no entryOwnerSession was supplied`,
        { specPath: input.specPath, entryStepId: entryStep.id, entryRole: entryStep.actor_role },
      );
    }

    assertBoundWorkflowTarget(entryOwner, this.queueRepo);

    const createdAt = this.now().toISOString();
    const preallocatedEntryQitemId = newQitemId();
    let entryQitemId: string | undefined;
    let entryQitemDestinationSession: string | undefined;
    let entryQitemNudge: boolean | undefined;
    let instanceId: string | undefined;
    let committedConcurrently = false;
    this.eventBus.withNotifyEnvelope((register) => {
      if (operationKey !== undefined) {
        const prior = this.recoverOperation(operationKey);
        if (prior) {
          if (prior.kind !== "ordinary-instantiate" || prior.receipt.requestDigest !== requestDigest) throw new WorkflowProjectorError("workflow_start_conflict", "Operation key already records a different operation.");
          committedConcurrently = true;
          return;
        }
      }
      const instance = this.instanceStore.create({
        workflowName: specRow.name,
        workflowVersion: specRow.version,
        // #2607: the run keeps the spec it starts with and its file; another file with this id and version can't move it.
        startedSpec: { sourcePath: specSource, spec: specRow.spec },
        rootObjective: input.rootObjective,
        runTitle: input.runTitle,
        createdBySession: input.createdBySession,
        initialFrontier: [],
        // R2 fix: set durable current_step_id at instantiate so the
        // projector resolves the correct step on the first project()
        // call without any trail-based inference.
        currentStepId: entryStep.id,
        // OPR.0.4.6.FAC1: the resolved rig binding persists with the
        // instance row (same txn as the entry packet).
        boundRig,
        boundPod,
        scope,
        lifecycle: input.lifecycle
          ? {
              ...input.lifecycle,
              binding: { ...input.lifecycle.binding, entryQitemId: preallocatedEntryQitemId },
            }
          : undefined,
      });
      instanceId = instance.instanceId;
      if (operationKey !== undefined) this.db.prepare(`INSERT INTO workflow_start_operations
        (operation_key, request_digest, instance_id, entry_qitem_id, created_at, actor_session) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(operationKey, requestDigest, instance.instanceId, preallocatedEntryQitemId, createdAt, input.createdBySession);

      // Create entry qitem in the same txn (gate-aware: a gated entry
      // rides the shipped human-route / handler-route write path).
      // OPR.0.4.6.WF5 FR-1 class (c) (guard code-review fold — the entry
      // twin of the projector's mid-flow stamp): a HUMAN-gated ENTRY
      // carries the class-(c) exception identity on the WF-2 item
      // itself, occurrence = the preallocated packet id. Handler-role
      // entries stay negative.
      const entryGateQitemId = preallocatedEntryQitemId;
      const entryGateException =
        entryGate && entryGateQitemId
          ? classifyGateTrip({
              workflowName: specRow.name,
              instanceId: instance.instanceId,
              gatedStepId: entryStep.id,
              gateKind: entryGate.kind,
              gatePacketId: entryGateQitemId,
              parkOn: entryGate.parkOn,
            })
          : null;
      const created = this.queueRepo.createWithinTransaction({
        qitemId: entryGateQitemId,
        sourceSession: input.createdBySession,
        destinationSession: entryOwner,
        body: workflowInstantiateBody({
          binding: instance.lifecycleBinding,
          library: this.guidanceLibrary,
          spec: specRow.spec,
          instanceId: instance.instanceId,
          entryStep,
          rootObjective: input.rootObjective,
          gate: entryGate,
          packetId: entryGateQitemId,
          ownerSession: entryOwner,
        }),
        priority: "routine",
        tier: entryGate?.tier ?? "mode2",
        tags: [
          "workflow",
          entryGate ? "gate" : "entry",
          `workflow:${specRow.name}`,
          `instance:${instance.instanceId}`,
          ...(entryGateException ? workflowExceptionTags(entryGateException.identity).filter((t) => !t.startsWith("workflow:") && !t.startsWith("instance:")) : []),
          ...packetScopeTags(instance, entryStep.id),
        ],
        summary: entryGate ? entryGate.summary ?? undefined : workflowRunSummary(instance.runTitle, entryStep),
        evidenceRef: entryGate?.evidenceRef ?? undefined,
      });
      entryQitemId = created.qitemId;
      entryQitemDestinationSession = created.destinationSession;
      entryQitemNudge = created.nudge;
      register(created.persistedEvent);

      const packetAddressed = specRow.spec.steps.some((step) => step.depends_on !== undefined);
      if (packetAddressed) {
        this.instanceStore.bindFrontierPacket({
          instanceId: instance.instanceId,
          packetId: created.qitemId,
          stepId: entryStep.id,
        });
      }

      // OPR.0.4.6.WF2 FR-5 (guard blocker 1): a HUMAN-gated ENTRY parks
      // in the same txn — the leg-1 blocked_on human-seat shape the
      // shipped resolve verb acts on (same as the projector's mid-flow
      // gate park).
      if (entryGate?.parkOn) {
        const parked = this.queueRepo.updateWithinTransaction({
          qitemId: created.qitemId,
          actorSession: input.createdBySession,
          state: "blocked",
          closureReason: "blocked_on",
          closureTarget: entryGate.parkOn,
          blockedOn: entryGate.parkOn,
          transitionNote: `workflow gate: parked on ${entryGate.parkOn} pending sign-off`,
        });
        register(parked.persistedEvent);
      }

      this.instanceStore.updateFrontier(instance.instanceId, [created.qitemId], entryGate ? "waiting" : "active", {
        // FR-5: guarded even here — the instance was created in this
        // txn at version 0; uniformity keeps every advance guarded.
        expectedVersion: instance.version,
      });

      // FR-3: arm the packet-addressed keepalive (or legacy instance job)
      // INSIDE the same txn that creates the entry packet. This covers the
      // commit-then-crash-before-nudge window from the very first step.
      if (this.watchdogJobsRepo) {
        ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
          instanceId: instance.instanceId,
          targetSession: entryOwner,
          registeredBySession: input.createdBySession,
          packetId: packetAddressed ? created.qitemId : undefined,
        });
      }

      register(
        this.eventBus.persistWithinTransaction({
          type: "workflow.instantiated",
          instanceId: instance.instanceId,
          workflowName: specRow.name,
          workflowVersion: specRow.version,
          createdBy: input.createdBySession,
        }),
      );
    });
    if (committedConcurrently) return this.instantiate(input);
    if (entryQitemId && entryQitemDestinationSession) {
      await this.queueRepo.maybeNudge(entryQitemId, entryQitemDestinationSession, entryQitemNudge, input.createdBySession);
    }

    const finalInstance = this.instanceStore.getByIdOrThrow(instanceId!);
    return {
      instance: finalInstance,
      spec: specRow,
      entryQitemId: entryQitemId!,
      entryOwnerSession: entryOwner,
      advisories: [...advisories, ...this.packetDestinationAdvisories([entryQitemId!])],
      replayed: false,
    };
  }

  /** Observe only committed packets; unavailable teaching must never undo work. */
  private packetDestinationAdvisories(packetIds: readonly string[]): string[] {
    return [...new Set(packetIds)].flatMap(packetId => {
      try {
        const packet = this.queueRepo.getById(packetId);
        if (!packet) throw new Error("packet lookup unavailable");
        const advisory = this.queueRepo.destinationAdvisory(packet.destinationSession);
        return advisory ? [advisory.message] : [];
      } catch {
        return [`Destination status unknown for recorded packet ${packetId}; advisory lookup unavailable.`];
      }
    });
  }

  async project(input: ProjectStepInput): Promise<ProjectStepResult> {
    const owner = this.queueRepo.getById(input.currentPacketId)?.destinationSession;
    const projected = await this.reportingRefusal({
      operation: "project",
      instanceId: input.instanceId,
      attempted: `rig workflow project of packet ${input.currentPacketId} with exit ${input.exit} by ${input.actorSession}`,
      actorSession: input.actorSession,
      identityProvenance: input.identityProvenance,
      writerRuntime: input.writerRuntime,
    }, (known) => {
      if (this.instanceStore.getById(input.instanceId)) known();
      return this.projector.project(input);
    });
    const destinationAdvisories = this.packetDestinationAdvisories(
      projected.nextQitemIds ?? (projected.nextQitemId ? [projected.nextQitemId] : []));
    const result = destinationAdvisories.length
      ? { ...projected, advisories: [...(projected.advisories ?? []), ...destinationAdvisories] }
      : projected;
    this.reconcileStuckExceptions(input.instanceId);
    // A known caller projecting another seat's packet is told so in the response. Nothing is refused and the owner isn't
    // notified: delegated work stays one call. A claimed or unknown-origin caller isn't a mismatch.
    const known = input.identityProvenance === "transport:v1" || input.identityProvenance === "relay:v1";
    if (!known || !owner || owner === input.actorSession) return result;
    return { ...result, advisories: [...(result.advisories ?? []),
      `recorded ${input.actorSession} as the agent that projected packet ${input.currentPacketId}, which is owned by ${owner}`] };
  }

  /** Recheck each recorded overdue packet, never a sibling's verdict. The
   * decision and closure share a transaction; boot repairs a crash after project. */
  reconcileStuckExceptions(instanceId?: string): number {
    let closed = 0;
    this.eventBus.withNotifyEnvelope((register) => {
      const rows = this.db.prepare(`SELECT qitem_id, tags FROM queue_items
        WHERE state IN ('pending','in-progress','blocked') AND json_valid(tags)
          AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'workflow-exception')
          AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'exception:stuck_overdue')
          AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?))`
      ).all(instanceId ?? null, `instance:${instanceId}`) as Array<{ qitem_id: string; tags: string }>;
      for (const row of rows) {
        const tags: unknown = JSON.parse(row.tags);
        if (!Array.isArray(tags)) continue;
        const one = (prefix: string): string | undefined => {
          const values = tags.filter((tag) => typeof tag === "string" && tag.startsWith(prefix));
          return values.length === 1 ? values[0]!.slice(prefix.length) : undefined;
        };
        const id = one("instance:");
        const packetId = one("occurrence:");
        if (!id || !packetId) continue;
        const instance = this.instanceStore.getById(id);
        const packet = this.queueRepo.getById(packetId);
        // Unknown or conflicting provenance cannot certify recovery.
        if (!instance || !packet || one("workflow:") !== instance.workflowName
          || !packet.tags?.includes(`instance:${id}`)
          || !packet.tags?.includes(`workflow:${instance.workflowName}`)) continue;
        if (!["active", "waiting", "completed", "failed", "aborted"].includes(instance.status)) continue;
        const live = instance.currentFrontier.includes(packetId)
          && (instance.status === "active" || instance.status === "waiting");
        if (live) {
          const anchor = packet.state === "in-progress"
            ? packet.closureRequiredAt ?? packet.claimedAt ?? packet.tsCreated : packet.tsCreated;
          if (!Number.isFinite(Date.parse(anchor))) continue;
          const binding = this.instanceStore.getFrontierBinding(id, packetId);
          const verdict = evaluateStepDeadline({ ...instance, currentFrontier: [packetId],
            currentStepId: binding?.stepId ?? instance.currentStepId }, [packet], this.now());
          if (verdict.state !== "healthy") continue;
        }
        const updated = this.queueRepo.updateWithinTransaction({
          qitemId: row.qitem_id, actorSession: instance.createdBySession,
          state: "done", closureReason: "no-follow-on",
          transitionNote: `workflow overdue occurrence resolved: instance ${id}, packet ${packetId}; ${live ? `packet is ${packet.state} and no longer overdue` : "packet is no longer an active frontier obligation"}`,
        });
        register(updated.persistedEvent);
        closed += 1;
      }
    });
    return closed;
  }

  inspect(instanceId: string): {
    instance: WorkflowInstance;
    frontier: Array<{
      packetId: string;
      stepId: string | null;
      ownerSession: string | null;
      queueState: string | null;
      blockedOn: string | null;
      targetedAction: "project" | "route" | "indeterminate";
      dependsOn: string[];
      gate: WorkflowStepSpec["gate"] | null;
      acceptance: WorkflowStepSpec["acceptance"] | null;
      proofSubject?: ProofSubjectRead;
      receiptRequired: boolean;
      deadline: WorkflowDeadlineVerdict;
      waiting: import("./queue-waiting.js").WaitingView | null;
    }>;
    failures: Array<WorkflowFailureOccurrence & { targetedAction: "resume" | "none" }>;
    unknowns: string[];
    boundaryObligations: LifecycleObligation[];
  } {
    const instance = this.instanceStore.getByIdOrThrow(instanceId);
    const unknowns: string[] = [];
    const specRow = this.specCache.getForInstance(instance);
    const spec = specRow?.spec;
    const frontier = instance.currentFrontier.map((packetId) => {
      const binding = this.instanceStore.getFrontierBinding(instanceId, packetId);
      const packet = this.queueRepo.getById(packetId);
      const stepId = binding?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null);
      const step = stepId ? spec?.steps.find((candidate) => candidate.id === stepId) : undefined;
      if (!binding && instance.currentFrontier.length > 1) unknowns.push(`frontier packet ${packetId} has no unique step binding`);
      if (!packet) unknowns.push(`frontier packet ${packetId} has no queue row`);
      return {
        packetId,
        stepId,
        ownerSession: packet?.destinationSession ?? null,
        queueState: packet?.state ?? null,
        blockedOn: packet?.blockedOn ?? null,
        waiting: packet?.waiting ?? null,
        targetedAction: stepId && packet ? "project" as const : "indeterminate" as const,
        dependsOn: step?.depends_on ?? [],
        gate: step?.gate ?? null,
        acceptance: step?.acceptance ?? null,
        ...(step && specRow && step.acceptance?.proof_subject
          ? { proofSubject: readWorkflowProofSubject(step, instance, specRow.sourcePath) } : {}),
        receiptRequired: stepId !== null && requiredLifecycleSteps(instance.lifecycleBinding).includes(stepId),
        deadline: evaluateStepDeadline(
          { ...instance, currentFrontier: [packetId], currentStepId: stepId },
          packet ? [packet] : [],
          this.now(),
        ),
      };
    });
    const failureResumeAvailable = instance.status !== "completed" && instance.status !== "aborted";
    const failures = this.instanceStore.listFailureOccurrences(instanceId).map((failure) => ({
      ...failure,
      targetedAction: failure.status === "unresolved" && failureResumeAvailable
        ? "resume" as const
        : "none" as const,
    }));
    return { instance, frontier, failures, unknowns, boundaryObligations: lifecycleObligations(this.db, instanceId, instance.lifecycleBinding, spec?.steps ?? [], instance.currentFrontier) };
  }

  async abort(input: { instanceId: string; reason: string; actorSession: string; identityProvenance?: string | null; writerRuntime?: string }): Promise<{
    instanceId: string;
    closedPacketIds: string[];
    /** Frontier packets the queue had already closed (done or handed-off): recorded on the workflow, queue row untouched. */
    alreadyClosedPacketIds?: string[];
    advisories?: string[];
    status: "aborted";
  }> {
    if (!input.reason.trim()) {
      throw new WorkflowProjectorError("abort_reason_required", "workflow abort requires a non-empty reason");
    }
    const closedPacketIds: string[] = [];
    const alreadyClosedPacketIds: string[] = [];
    const advisories: string[] = [];
    await this.reportingRefusal({
      operation: "abort",
      instanceId: input.instanceId,
      attempted: `rig workflow abort by ${input.actorSession}, reason: ${input.reason}`,
      actorSession: input.actorSession,
      identityProvenance: input.identityProvenance,
      writerRuntime: input.writerRuntime,
    }, (known) => this.eventBus.withNotifyEnvelope((register) => {
      const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
      known();
      if (instance.status === "completed" || instance.status === "aborted") {
        throw new WorkflowProjectorError("instance_not_abortable", `instance ${instance.instanceId} is ${instance.status}`, { instanceId: instance.instanceId, status: instance.status });
      }
      const spec = this.specCache.getForInstance(instance)?.spec;
      const bindingByPacket = new Map(this.instanceStore.listFrontierBindings(instance.instanceId).map((binding) => [binding.packetId, binding]));
      const closedAt = this.now().toISOString();
      for (const packetId of instance.currentFrontier) {
        const packet = this.queueRepo.getById(packetId);
        if (!packet) throw new WorkflowProjectorError("packet_not_found", `frontier packet ${packetId} not found`, { instanceId: instance.instanceId, packetId });
        const binding = bindingByPacket.get(packetId);
        const stepId = binding?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null);
        if (!stepId) throw new WorkflowProjectorError("frontier_binding_indeterminate", `cannot abort: packet ${packetId} has no step binding`, { instanceId: instance.instanceId, packetId });
        const step = spec?.steps.find((candidate) => candidate.id === stepId);
        // A frontier packet the queue already closed (an ordinary `rig queue handoff`, or `rig queue handoff-and-complete`,
        // doesn't move the workflow) has nothing left to cancel, and canceling it would reopen a terminal row. The abort records it on the
        // workflow without writing its queue row; a handoff successor stays as the queue left it, and the advisory names it.
        const alreadyClosed = isTerminalState(packet.state);
        if (alreadyClosed) {
          // `rig queue handoff` leaves it handed-off and `rig queue handoff-and-complete` leaves it done; both record the
          // successor's handed_off_from.
          const successors = (this.db.prepare("SELECT qitem_id FROM queue_items WHERE handed_off_from = ?").all(packetId) as Array<{ qitem_id: string }>)
            .map((row) => this.queueRepo.getById(row.qitem_id)).filter((row) => row !== null);
          // Only a live successor can still be canceled; a closed one is named for the record, with no command to run.
          const live = successors.filter((row) => isBlockerLive(row.state));
          const named = successors.length > 0
            ? `; its successor ${successors.map((row) => `${row.qitemId} (${row.destinationSession}, ${row.state})`).join(", ")} is left as the queue has it`
            : "";
          const howToStop = live.length > 0
            ? `: if that work should stop too, ${live.map((row) => `rig queue update ${row.qitemId} --state canceled`).join("; ")}`
            : "";
          advisories.push(`packet ${packetId} was already ${packet.state} in the queue, so the abort recorded it on the workflow without writing its queue row${named}${howToStop}`);
        } else {
          const closed = this.queueRepo.updateWithinTransaction({
            qitemId: packetId,
            actorSession: input.actorSession,
            identityProvenance: input.identityProvenance ?? null,
            writerRuntime: input.writerRuntime,
            viaWorkflowVerb: true,
            state: "canceled",
            transitionNote: `workflow abort by ${input.actorSession}: ${input.reason}`,
          });
          register(closed.persistedEvent);
        }
        this.trailLog.record({
          instanceId: instance.instanceId,
          stepId,
          stepRole: step?.actor_role ?? "unknown",
          closedAt,
          closureReason: "failed",
          closureEvidence: { abort: { reason: input.reason, actorSession: input.actorSession, ...(alreadyClosed ? { queueState: packet.state } : {}) } },
          actorSession: input.actorSession,
          nextQitemId: null,
          priorQitemId: packetId,
        });
        this.instanceStore.removeFrontierBinding(instance.instanceId, packetId);
        (alreadyClosed ? alreadyClosedPacketIds : closedPacketIds).push(packetId);
      }
      this.instanceStore.updateFrontier(instance.instanceId, [], "aborted", {
        currentStepId: "clear",
        completedAt: closedAt,
        expectedVersion: instance.version,
        lastContinuationDecision: { action: "abort", actorSession: input.actorSession, reason: input.reason, closedPacketIds,
          ...(alreadyClosedPacketIds.length > 0 ? { alreadyClosedPacketIds } : {}) },
      });
      if (this.watchdogJobsRepo) disarmAllWorkflowKeepalives(this.watchdogJobsRepo, instance.instanceId, `workflow_aborted: ${input.reason}`);
      register(this.eventBus.persistWithinTransaction({ type: "workflow.failed", instanceId: instance.instanceId, workflowName: instance.workflowName, reason: `aborted: ${input.reason}` }));
    }));
    return {
      instanceId: input.instanceId,
      closedPacketIds,
      ...(alreadyClosedPacketIds.length > 0 ? { alreadyClosedPacketIds, advisories } : {}),
      status: "aborted",
    };
  }

  /** Runs one operation on an instance (abort, route, project, resume, revise). A named refusal raised after `known()`
   *  (the request named a known instance, and passed the operation's own input checks) has rolled back whole: the
   *  instance's owner hears about it through the failed-step notice's route (or the instance's open failed-step notice
   *  is named), and the same refusal is rethrown carrying the committed state, a supported next action and what was
   *  sent. Input refused before an instance is known, and a refusal that only asks the caller to correct its request
   *  (isRequestCorrection), notify no one and keep their existing answer. */
  private async reportingRefusal<T>(
    request: Pick<Parameters<typeof reportWorkflowOperationRefusal>[0],
      "operation" | "instanceId" | "attempted" | "actorSession" | "identityProvenance" | "writerRuntime">,
    run: (known: () => void) => T | Promise<T>,
  ): Promise<T> {
    let instanceKnown = false;
    try {
      return await run(() => { instanceKnown = true; });
    } catch (error) {
      if (!instanceKnown || !isWorkflowOperationRefusal(error) || isRequestCorrection(error.code)) throw error;
      let answer: WorkflowRefusalAnswer;
      try {
        answer = await reportWorkflowOperationRefusal({
          ...request,
          db: this.db,
          queueRepo: this.queueRepo,
          refusal: { code: error.code, message: error.message },
          readBack: () => this.inspect(request.instanceId),
          resolveRoute: (instance) => this.resolveExceptionRouteFor(
            instance.workflowName, instance.workflowVersion, "unmapped_failed", instance.boundRig, instance.instanceId),
          humanFallbackSeat: this.exceptionDial?.humanFallbackSeat,
        });
      } catch (reportError) {
        // The report never replaces the refusal.
        answer = { committedState: null, nextAction: null, ownerNotice: { state: "not_recorded",
          message: `No owner notice was created: ${reportError instanceof Error ? reportError.message : String(reportError)}` } };
      }
      throw withRefusalAnswer(error, answer);
    }
  }

  /**
   * OPR.0.4.6.WF3 FR-4 — `route`: re-target the CURRENT FRONTIER step
   * of a live instance to a new owner. THE ADJUDICATED MECHANISM
   * (arch, formal, on the advance-authority ground): CLOSE + RECREATE
   * + FRONTIER REBIND in ONE scribe transaction. Revocation is
   * STRUCTURAL: the old packet leaves the frontier inside this txn, so
   * a zombie old owner's stale `project` hits the shipped
   * `packet_not_on_frontier` 409 — zero new validation machinery on
   * the hot advance path (the weighed-and-rejected alternative).
   *
   * The observable contract (PRD FR-4 (1)-(8)):
   *   (1) owner = target after route      (5) frontier non-dangling
   *   (2) current_step_id UNCHANGED       (6) additive event detail
   *   (3) actor+reason+old→new durable    (7) pin + version guard held
   *   (4) NO forged completion closure    (8) zombie structurally 409'd
   * Route is NOT an advance: hop_count does not bump (max_hops counts
   * steps, not re-targets); BR-3 — `project` stays the sole advance.
   */
  /**
   * OPR.0.4.6.WF5 FR-4 — RESUME from where it stopped (redrive
   * semantics, the one engine extension). One scribe transaction:
   * failed → active REBOUND to the failed step, a FRESH frontier packet
   * to the step's RE-RESOLVED owner, the trail preserved and extended
   * (completed steps never re-run), the livelock rail re-baselined
   * (hops-since-resume — exactly one more bounded window), the redrive
   * count recorded, open exception items for THIS occurrence closed
   * (resolve+resume closes the occurrence; a later re-failure is a NEW
   * occurrence), keepalive re-armed, additive workflow.resumed event.
   *
   * THE ARCH PIN (plan Rev-2, binding): the owner is RE-RESOLVED
   * through the SAME resolution path projection uses
   * (resolveDefaultOwner — preferred_targets + harness reconciliation),
   * NEVER copied from the closed packet's recorded destination: a dead
   * seat is a common CAUSE of the exception, and resume is the one
   * sanctioned re-resolution point (FAC-1 R1) the binding layer later
   * upgrades uniformly.
   *
   * The resumer may instead NAME the owner (`ownerSession`, `--owner`):
   * it is checked like an explicit `--next-owner` (harness pin + bound
   * target) and recorded as named, so the redrive and its wake go to that
   * seat and never touch the role's default. An empty or blank one names
   * nobody: the owner is resolved as without it, and `ownerNote` says so.
   */
  async resume(input: {
    instanceId: string;
    occurrenceId?: string;
    decision?: string;
    ownerSession?: string;
    actorSession: string;
    identityProvenance?: string | null;
    writerRuntime?: string;
  }): Promise<{
    instanceId: string;
    stepId: string;
    newPacketId: string;
    ownerSession: string;
    ownerSource?: "named" | "resolved";
    ownerNote?: string;
    currentOwnerSession?: string;
    resumeCount: number;
    exceptionItemsClosed: number;
    absorbedReplay?: boolean;
  }> {
    return this.reportingRefusal({
      operation: "resume",
      instanceId: input.instanceId,
      attempted: `rig workflow resume ${input.instanceId}${input.occurrenceId ? ` --occurrence ${input.occurrenceId}` : ""}${input.ownerSession?.trim() ? ` --owner ${input.ownerSession}` : ""} by ${input.actorSession}${input.decision ? `, decision: ${input.decision}` : ""}`,
      actorSession: input.actorSession,
      identityProvenance: input.identityProvenance,
      writerRuntime: input.writerRuntime,
    }, (known) => {
      if (this.instanceStore.getById(input.instanceId)) known();
      return this.resumeInstance(input);
    });
  }

  /** resume's own work; the public resume reports a refusal of it to the instance's owner. */
  private async resumeInstance(input: Parameters<WorkflowRuntime["resume"]>[0]): ReturnType<WorkflowRuntime["resume"]> {
    if (input.ownerSession !== undefined && !input.ownerSession.trim()) {
      const result = await this.resumeInstance({ ...input, ownerSession: undefined });
      // An absorbed replay redrove nothing, so it resolved no owner: say it was already resumed instead.
      const ownerNote = result.absorbedReplay
        ? `--owner was empty; replay absorbed, already resumed to ${result.ownerSession}`
        : "--owner was empty; the owner was resolved";
      return { ...result, ownerNote };
    }
    const occurrences = this.instanceStore.listFailureOccurrences(input.instanceId);
    if (input.occurrenceId || occurrences.length > 0) {
      return this.resumeFailureOccurrence(input);
    }
    let result!: {
      instanceId: string;
      stepId: string;
      newPacketId: string;
      ownerSession: string;
      ownerSource: "named" | "resolved";
      resumeCount: number;
      exceptionItemsClosed: number;
    };
    let nudgeTo: { qitemId: string; session: string; nudge: boolean | undefined } | null = null;

    this.eventBus.withNotifyEnvelope((register) => {
      const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
      if (instance.status !== "failed") {
        throw new WorkflowProjectorError(
          "instance_not_failed",
          `instance ${instance.instanceId} is ${instance.status}; resume re-drives FAILED instances only (a waiting instance resumes via the shipped project path; an active instance needs no resume)` ,
          { instanceId: instance.instanceId, status: instance.status, expectedStatus: "failed" },
        );
      }
      const specRow = this.specCache.getForInstance(instance);
      if (!specRow) {
        throw new WorkflowProjectorError(
          "spec_not_cached",
          `workflow spec ${instance.workflowName}@${instance.workflowVersion} is not in the spec cache; re-register its file (workflows-folder scan, or instantiate by path) to refresh it before resuming`,
          { workflowName: instance.workflowName, workflowVersion: instance.workflowVersion },
        );
      }
      const spec = specRow.spec;
      const decision = (instance.lastContinuationDecision ?? {}) as {
        currentStep?: string;
        closedPacket?: string;
      };
      const failedStepId = decision.currentStep;
      const failedPacketId = decision.closedPacket;
      if (!failedStepId) {
        throw new WorkflowProjectorError(
          "resume_step_unrecoverable",
          `instance ${instance.instanceId} carries no recorded failed step (pre-R2 row without lastContinuationDecision.currentStep); cannot rebind — instantiate a fresh run`,
          { instanceId: instance.instanceId },
        );
      }
      const step = spec.steps.find((st) => st.id === failedStepId);
      if (!step) {
        throw new WorkflowProjectorError(
          "resume_step_missing_from_spec",
          `failed step "${failedStepId}" no longer exists in ${instance.workflowName}@${instance.workflowVersion}; fix the spec (the cached version is authoritative for in-flight instances) or instantiate a fresh run`,
          { instanceId: instance.instanceId, stepId: failedStepId },
        );
      }

      // THE ARCH PIN: re-resolve, never copy.
      // OPR.0.4.6.FAC1 (call-site row 5): resume is the ONE sanctioned
      // re-resolution point and now runs the full tier stack — a bound
      // instance's role-only failed step re-resolves capability-aware
      // against CURRENT inventory (a dead seat is a common CAUSE of the
      // exception; the redrive picks the seat that is eligible NOW).
      // A named owner skips the re-resolution and gets the explicit-owner checks.
      const runtimeOf = (session: string) => nodeRuntimeOf(this.db, session);
      if (input.ownerSession) reconcileExplicitOwnerHarness(step, input.ownerSession, runtimeOf);
      const ownerSource = input.ownerSession ? "named" : "resolved";
      const owner = input.ownerSession || resolveDefaultOwner(
        spec,
        step,
        runtimeOf,
        roleResolutionContext(this.db, instance.boundRig, instance.boundPod),
      );
      if (!owner) {
        throw new WorkflowProjectorError(
          "next_owner_unresolved",
          `cannot resolve an owner for failed step "${step.id}" (role "${step.actor_role}"); add preferred_targets to the role before resuming`,
          { instanceId: instance.instanceId, stepId: step.id, role: step.actor_role },
        );
      }

      assertBoundWorkflowTarget(owner, this.queueRepo);

      // Fresh frontier packet — the redrive delivery. The --decision
      // text lands durably in the packet body (the resumer’s
      // instruction reaches the step owner).
      const redrivePacketId = newQitemId();
      const created = this.queueRepo.createWithinTransaction({
        qitemId: redrivePacketId,
        sourceSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null,
        writerRuntime: input.writerRuntime,
        destinationSession: owner,
        body: withWorkflowContinuation({
          binding: instance.lifecycleBinding,
          library: this.guidanceLibrary,
          body:
            `WORKFLOW RESUME (redrive)\n` +
            `workflow: ${instance.workflowName} v${instance.workflowVersion}\n` +
            `instance: ${instance.instanceId}\n` +
            `step: ${step.id} (role ${step.actor_role}) — re-driven from the recorded failure; completed steps are NOT re-run\n` +
            `resumed by: ${input.actorSession} (redrive #${(instance.resumeCount ?? 0) + 1})\n` +
            (ownerSource === "named" ? `owner: ${owner} (named by ${input.actorSession})\n` : "") +
            (input.decision ? `decision: ${input.decision}\n` : "") +
            `history: rig workflow trace ${instance.instanceId}`,
          instanceId: instance.instanceId,
          packetId: redrivePacketId,
          ownerSession: owner,
          step,
          contextRefs: specRow.spec.context_refs,
        }),
        priority: "routine",
        tier: "mode2",
        tags: [
          "workflow",
          "resume",
          `workflow:${instance.workflowName}`,
          `instance:${instance.instanceId}`,
          ...packetScopeTags(instance, step.id),
        ],
        chainOfRecord: failedPacketId ? [failedPacketId] : undefined,
      });
      register(created.persistedEvent);
      nudgeTo = { qitemId: created.qitemId, session: created.destinationSession, nudge: created.nudge };
      // P34: stage the redrive packet's wake intent inside this transaction.
      this.queueRepo.stageHandoffWake(
        created.qitemId,
        input.actorSession,
        created.destinationSession,
        input.identityProvenance ?? null,
        created.nudge,
      );

      // Resolve+resume CLOSES the occurrence: open exception items for
      // THIS episode close honestly with resume provenance. A later
      // re-failure mints a NEW packet id = a NEW occurrence (never
      // hidden behind this resolved past).
      const exceptionItemsClosed = failedPacketId
        ? this.closeFailureExceptions(instance.instanceId, failedPacketId, step.id, input, register)
        : 0;

      // Frontier rebind + status + THE LIVELOCK RAIL: hops_baseline =
      // hopCount at resume (one fresh bounded window under the same
      // max_hops), resume_count recorded, version guard held
      // (concurrent resumes: exactly one commits).
      this.instanceStore.updateFrontier(instance.instanceId, [created.qitemId], "active", {
        currentStepId: step.id,
        expectedVersion: instance.version,
        resumeStamp: {
          resumeCount: (instance.resumeCount ?? 0) + 1,
          hopsBaseline: instance.hopCount,
        },
      });
      this.recordResumeTrail({ instanceId: instance.instanceId, step, priorQitemId: failedPacketId ?? created.qitemId, redrivePacketId: created.qitemId, owner, ownerSource, input });

      // Keepalive re-arm for the redriven owner (in-txn, WF-1 FR-3).
      if (this.watchdogJobsRepo) {
        ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
          instanceId: instance.instanceId,
          targetSession: owner,
          registeredBySession: input.actorSession,
        });
      }

      register(
        this.eventBus.persistWithinTransaction({
          type: "workflow.resumed",
          instanceId: instance.instanceId,
          workflowName: instance.workflowName,
          stepId: step.id,
          resumedBy: input.actorSession,
          decision: input.decision ?? null,
          resumeCount: (instance.resumeCount ?? 0) + 1,
          ownerSession: owner,
          ownerSource,
        }),
      );

      result = {
        instanceId: instance.instanceId,
        stepId: step.id,
        newPacketId: created.qitemId,
        ownerSession: owner,
        ownerSource,
        resumeCount: (instance.resumeCount ?? 0) + 1,
        exceptionItemsClosed,
      };

      // P34 (site :791) — NO SEAM ASSERT HERE, deliberately.
      //
      // Canonical correction:
      // "Intent goes on :791; the assert runs only where a real source->successor
      // pair exists." This transaction has no such pair. The N exception closes
      // above are terminal closes with NO successor of their own (`no-follow-on`),
      // and the redrive packet's own predecessor — the failed packet — was closed
      // in an EARLIER transaction, not this one.
      //
      // Anchoring the seam on one of those closes against this packet would pair a
      // close with a successor that is not its own: the assert would pass because
      // the intent for an UNRELATED successor exists, so it could never fail. That
      // is the exact pairing 5764 forbids, and a prior revision of this file did
      // it once rather than N times, which made it no less vacuous.
      //
      // The redrive packet's wake is still DURABLE — stageWakeIntent above commits
      // it atomically with this transaction. What is absent is a paired close for
      // the seam to roll back against, and inventing one would buy a green check
      // that asserts nothing.
    });
    // Closure-assignment cast (the shipped post-commit idiom): TS cannot
    // track the txn-closure write, so narrow via the cast.
    const resumeNudge = nudgeTo as { qitemId: string; session: string; nudge: boolean | undefined } | null;
    if (resumeNudge) {
      // P34: deliver via the SHARED staged-intent path (claims + finalizes the
      // row staged in the txn, so recovery cannot re-send it); falls back to the
      // best-effort nudge when no intent store is attached.
      await this.queueRepo.deliverWakeForSuccessor(
        resumeNudge.qitemId,
        resumeNudge.session,
        resumeNudge.nudge,
        input.actorSession,
      );
    }
    return result;
  }

  /** Called inside the redrive transaction; only this instance's failed packet is resolved. */
  private closeFailureExceptions(
    instanceId: string,
    failedPacketId: string,
    stepId: string,
    input: { actorSession: string; decision?: string; identityProvenance?: string | null; writerRuntime?: string },
    register: (event: PersistedEvent) => void,
  ): number {
    const openItems = this.db.prepare(
      `SELECT qitem_id FROM queue_items
       WHERE state IN ('pending','in-progress','blocked')
         AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'workflow-exception')
         AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
         AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`,
    ).all(`instance:${instanceId}`, `occurrence:${failedPacketId}`) as Array<{ qitem_id: string }>;
    for (const row of openItems) {
      const closed = this.queueRepo.updateWithinTransaction({
        qitemId: row.qitem_id,
        actorSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null,
        writerRuntime: input.writerRuntime,
        state: "done",
        closureReason: "no-follow-on",
        transitionNote: `workflow resume: occurrence resolved by ${input.actorSession} redriving step ${stepId}${input.decision ? ` — ${input.decision}` : ""}`,
      });
      register(closed.persistedEvent);
    }
    return openItems.length;
  }

  /** The resume line in the step trail (`rig workflow trace`): who the redrive went to, and whether that owner was named or resolved. */
  private recordResumeTrail(args: {
    instanceId: string;
    step: { id: string; actor_role: string };
    priorQitemId: string;
    redrivePacketId: string;
    owner: string;
    ownerSource: "named" | "resolved";
    occurrenceId?: string;
    input: { actorSession: string; decision?: string };
  }): void {
    this.trailLog.record({
      instanceId: args.instanceId,
      stepId: args.step.id,
      stepRole: args.step.actor_role,
      closedAt: this.now().toISOString(),
      closureReason: "resumed",
      closureEvidence: { resume: {
        ownerSession: args.owner,
        ownerSource: args.ownerSource,
        actorSession: args.input.actorSession,
        decision: args.input.decision ?? null,
        ...(args.occurrenceId ? { occurrenceId: args.occurrenceId } : {}),
      } },
      actorSession: args.input.actorSession,
      nextQitemId: args.redrivePacketId,
      priorQitemId: args.priorQitemId,
    });
  }

  private async resumeFailureOccurrence(input: {
    instanceId: string;
    occurrenceId?: string;
    decision?: string;
    ownerSession?: string;
    actorSession: string;
    identityProvenance?: string | null;
    writerRuntime?: string;
  }): Promise<{
    instanceId: string;
    stepId: string;
    newPacketId: string;
    ownerSession: string;
    ownerSource?: "named" | "resolved";
    currentOwnerSession?: string;
    resumeCount: number;
    exceptionItemsClosed: number;
    absorbedReplay?: boolean;
  }> {
    const all = this.instanceStore.listFailureOccurrences(input.instanceId);
    const selected = input.occurrenceId
      ? all.find((occurrence) => occurrence.occurrenceId === input.occurrenceId)
      : undefined;
    if (selected?.status === "resolved" && selected.redrivePacketId) {
      if (selected.resumeDecision !== (input.decision ?? null)) {
        throw new WorkflowProjectorError(
          "failure_occurrence_replay_conflict",
          `failure occurrence ${selected.occurrenceId} was already resumed with different decision bytes`,
          {
            instanceId: input.instanceId,
            occurrenceId: selected.occurrenceId,
            expectedDecision: selected.resumeDecision,
            attemptedDecision: input.decision ?? null,
          },
        );
      }
      const packet = this.queueRepo.getById(selected.redrivePacketId);
      if (!packet) {
        throw new WorkflowProjectorError("failure_occurrence_replay_indeterminate", `resolved occurrence ${selected.occurrenceId} points to missing redrive packet ${selected.redrivePacketId}`, { instanceId: input.instanceId, occurrenceId: selected.occurrenceId });
      }
      // Compare with the owner the occurrence was resumed to, not the packet's current owner: a fallback reroute
      // rewrites destination_session in place but appends `fallback-from:<previous>` to chain_of_record, so the
      // first such entry is the original destination (and with none, the destination never changed).
      const fallbackFrom = packet.chainOfRecord?.find((entry) => entry.startsWith("fallback-from:"));
      const resumedOwner = fallbackFrom ? fallbackFrom.slice("fallback-from:".length) : packet.destinationSession;
      if (input.ownerSession && input.ownerSession !== resumedOwner) {
        throw new WorkflowProjectorError(
          "failure_occurrence_replay_conflict",
          `failure occurrence ${selected.occurrenceId} was already resumed to ${resumedOwner} (now owned by ${packet.destinationSession}), not ${input.ownerSession}`,
          { instanceId: input.instanceId, occurrenceId: selected.occurrenceId, expectedOwner: resumedOwner, currentOwner: packet.destinationSession, attemptedOwner: input.ownerSession },
        );
      }
      const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
      return { instanceId: input.instanceId, stepId: selected.stepId, newPacketId: selected.redrivePacketId, ownerSession: resumedOwner, currentOwnerSession: packet.destinationSession, resumeCount: instance.resumeCount, exceptionItemsClosed: 0, absorbedReplay: true };
    }
    const unresolved = all.filter((occurrence) => occurrence.status === "unresolved");
    if (!input.occurrenceId && unresolved.length !== 1) {
      throw new WorkflowProjectorError("failure_occurrence_required", `instance ${input.instanceId} has ${unresolved.length} unresolved failure occurrences; --occurrence is required`, { instanceId: input.instanceId, candidates: unresolved });
    }
    const occurrence = input.occurrenceId ? selected : unresolved[0];
    if (!occurrence || occurrence.status !== "unresolved") {
      throw new WorkflowProjectorError("failure_occurrence_not_unresolved", `failure occurrence ${input.occurrenceId ?? "(unspecified)"} is not unresolved`, { instanceId: input.instanceId, occurrenceId: input.occurrenceId ?? null });
    }

    let output!: {
      instanceId: string;
      stepId: string;
      newPacketId: string;
      ownerSession: string;
      ownerSource: "named" | "resolved";
      resumeCount: number;
      exceptionItemsClosed: number;
    };
    let wake: { qitemId: string; session: string; nudge: boolean | undefined } | null = null;
    this.eventBus.withNotifyEnvelope((register) => {
      const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
      if (instance.status === "completed" || instance.status === "aborted") {
        throw new WorkflowProjectorError("instance_not_resumable", `instance ${instance.instanceId} is ${instance.status}`, { instanceId: instance.instanceId, status: instance.status });
      }
      const specRow = this.specCache.getForInstance(instance);
      if (!specRow) throw new WorkflowProjectorError("spec_not_cached", `workflow spec ${instance.workflowName}@${instance.workflowVersion} is not cached`);
      const step = specRow.spec.steps.find((candidate) => candidate.id === occurrence.stepId);
      if (!step) throw new WorkflowProjectorError("resume_step_missing_from_spec", `failed step "${occurrence.stepId}" no longer exists`, { instanceId: instance.instanceId, stepId: occurrence.stepId });
      const runtimeOf = (session: string) => nodeRuntimeOf(this.db, session);
      if (input.ownerSession) reconcileExplicitOwnerHarness(step, input.ownerSession, runtimeOf);
      const ownerSource = input.ownerSession ? "named" : "resolved";
      const owner = input.ownerSession || resolveDefaultOwner(specRow.spec, step, runtimeOf, roleResolutionContext(this.db, instance.boundRig, instance.boundPod));
      if (!owner) throw new WorkflowProjectorError("next_owner_unresolved", `cannot resolve owner for failed step "${step.id}"`);
      assertBoundWorkflowTarget(owner, this.queueRepo);
      const redrivePacketId = newQitemId();
      const created = this.queueRepo.createWithinTransaction({
        qitemId: redrivePacketId,
        sourceSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null,
        writerRuntime: input.writerRuntime,
        destinationSession: owner,
        body: withWorkflowContinuation({
          binding: instance.lifecycleBinding,
          library: this.guidanceLibrary,
          body: `WORKFLOW RESUME (packet redrive)\nworkflow: ${instance.workflowName} v${instance.workflowVersion}\ninstance: ${instance.instanceId}\noccurrence: ${occurrence.occurrenceId}\nstep: ${step.id}\n${ownerSource === "named" ? `owner: ${owner} (named by ${input.actorSession})\n` : ""}${input.decision ? `decision: ${input.decision}\n` : ""}`,
          instanceId: instance.instanceId,
          packetId: redrivePacketId,
          ownerSession: owner,
          step,
          contextRefs: specRow.spec.context_refs,
        }),
        priority: "routine",
        tier: "mode2",
        tags: ["workflow", "resume", `workflow:${instance.workflowName}`, `instance:${instance.instanceId}`, `occurrence:${occurrence.occurrenceId}`, ...packetScopeTags(instance, step.id)],
        chainOfRecord: [occurrence.failedPacketId],
      });
      register(created.persistedEvent);
      this.queueRepo.stageHandoffWake(created.qitemId, input.actorSession, created.destinationSession, input.identityProvenance ?? null, created.nudge);
      this.instanceStore.bindFrontierPacket({
        instanceId: instance.instanceId,
        packetId: created.qitemId,
        stepId: occurrence.stepId,
        branchDrive: occurrence.branchDrive + 1,
        hopCount: occurrence.hopCount,
        hopsBaseline: occurrence.hopCount,
      });
      this.instanceStore.resolveFailureOccurrence(instance.instanceId, occurrence.occurrenceId, created.qitemId, input.decision);
      const exceptionItemsClosed = this.closeFailureExceptions(instance.instanceId, occurrence.failedPacketId, step.id, input, register);
      const nextFrontier = [...instance.currentFrontier, created.qitemId];
      const bindings = this.instanceStore.listFrontierBindings(instance.instanceId);
      this.instanceStore.updateFrontier(instance.instanceId, nextFrontier, "active", {
        currentStepId: bindings.length === 1 ? bindings[0]!.stepId : "clear",
        expectedVersion: instance.version,
        resumeStamp: { resumeCount: instance.resumeCount + 1, hopsBaseline: instance.hopCount },
        lastContinuationDecision: { action: "resume_occurrence", occurrenceId: occurrence.occurrenceId, redrivePacketId: created.qitemId, actorSession: input.actorSession, decision: input.decision ?? null, ownerSession: owner, ownerSource },
      });
      this.recordResumeTrail({ instanceId: instance.instanceId, step, priorQitemId: occurrence.failedPacketId, redrivePacketId: created.qitemId, owner, ownerSource, occurrenceId: occurrence.occurrenceId, input });
      if (this.watchdogJobsRepo) ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
        instanceId: instance.instanceId,
        packetId: created.qitemId,
        targetSession: owner,
        registeredBySession: input.actorSession,
      });
      register(this.eventBus.persistWithinTransaction({ type: "workflow.resumed", instanceId: instance.instanceId, workflowName: instance.workflowName, stepId: step.id, occurrenceId: occurrence.occurrenceId, resumedBy: input.actorSession, decision: input.decision ?? null, resumeCount: instance.resumeCount + 1, ownerSession: owner, ownerSource }));
      wake = { qitemId: created.qitemId, session: created.destinationSession, nudge: created.nudge };
      output = { instanceId: instance.instanceId, stepId: step.id, newPacketId: created.qitemId, ownerSession: owner, ownerSource, resumeCount: instance.resumeCount + 1, exceptionItemsClosed };
    });
    const nudge = wake as { qitemId: string; session: string; nudge: boolean | undefined } | null;
    if (nudge) await this.queueRepo.deliverWakeForSuccessor(nudge.qitemId, nudge.session, nudge.nudge, input.actorSession);
    return output;
  }

  async route(input: {
    instanceId: string;
    packetId?: string;
    toSession: string;
    actorSession: string;
    identityProvenance?: string | null;
    writerRuntime?: string;
    reason?: string;
  }): Promise<{
    instanceId: string;
    stepId: string | null;
    closedPacketId: string;
    newPacketId: string;
    fromSession: string;
    toSession: string;
    instanceStatus: WorkflowInstance["status"];
    /** The packet was already handed off by an ordinary queue handoff; its successor (in this state) was adopted. */
    adoptedHandoff?: { successorState: string };
  }> {
    let result!: {
      instanceId: string;
      stepId: string | null;
      closedPacketId: string;
      newPacketId: string;
      fromSession: string;
      toSession: string;
      instanceStatus: WorkflowInstance["status"];
      adoptedHandoff?: { successorState: string };
    };
    let nudgeTo: { qitemId: string; session: string; nudge: boolean | undefined } | null = null;

    await this.reportingRefusal({
      operation: "route",
      instanceId: input.instanceId,
      attempted: `rig workflow route ${input.instanceId}${input.packetId ? ` --packet ${input.packetId}` : ""} --to ${input.toSession} by ${input.actorSession}${input.reason ? `, reason: ${input.reason}` : ""}`,
      actorSession: input.actorSession,
      identityProvenance: input.identityProvenance,
      writerRuntime: input.writerRuntime,
    }, (known) => this.eventBus.withNotifyEnvelope((register) => {
      const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
      known();
      if (instance.status !== "active" && instance.status !== "waiting") {
        throw new WorkflowProjectorError(
          "instance_not_active",
          `instance ${instance.instanceId} is ${instance.status}; only a live (active|waiting) instance can be re-routed`,
          { instanceId: instance.instanceId, status: instance.status },
        );
      }
      // A frontier packet an ordinary queue handoff already closed (`rig queue handoff` doesn't move the workflow): the
      // queue's own successor carries the step on. Routing it to that same handoff target adopts the successor onto the
      // frontier, instead of closing the closed packet again (the queue refuses) and assigning the step a second time.
      // Only a packet handed off to this target, with exactly one successor there, qualifies. No queue row is written.
      const handoffSuccessorOf = (packetId: string) => {
        const packet = this.queueRepo.getById(packetId);
        if (packet?.state !== "handed-off" || packet.closureTarget !== input.toSession) return null;
        const rows = this.db.prepare("SELECT qitem_id FROM queue_items WHERE handed_off_from = ? LIMIT 2").all(packetId) as Array<{ qitem_id: string }>;
        const successor = rows.length === 1 ? this.queueRepo.getById(rows[0]!.qitem_id) : null;
        return successor?.destinationSession === input.toSession ? { packet, successor } : null;
      };
      // The same adoption again: the successor already holds the packet's place, so it's reported with no writes.
      const adoptionReplay = (adopted: NonNullable<ReturnType<typeof handoffSuccessorOf>>) => {
        const binding = this.instanceStore.getFrontierBinding(instance.instanceId, adopted.successor.qitemId);
        result = {
          instanceId: instance.instanceId,
          stepId: binding?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null),
          closedPacketId: adopted.packet.qitemId,
          newPacketId: adopted.successor.qitemId, fromSession: adopted.packet.destinationSession, toSession: input.toSession,
          instanceStatus: instance.status, adoptedHandoff: { successorState: adopted.successor.state },
        };
      };
      let oldPacketId = input.packetId;
      if (!oldPacketId) {
        if (instance.currentFrontier.length !== 1) {
          if (instance.currentFrontier.length === 0) {
            throw new WorkflowProjectorError(
              "packet_not_found",
              `instance ${instance.instanceId} has an empty frontier; nothing to re-route`,
              { instanceId: instance.instanceId },
            );
          }
          const candidates = instance.currentFrontier.map((packetId) => {
            const binding = this.instanceStore.getFrontierBinding(instance.instanceId, packetId);
            const packet = this.queueRepo.getById(packetId);
            return { packetId, stepId: binding?.stepId ?? null, ownerSession: packet?.destinationSession ?? null };
          });
          throw new WorkflowProjectorError(
            "frontier_packet_required",
            `instance ${instance.instanceId} has ${instance.currentFrontier.length} live packets; --packet is required`,
            { instanceId: instance.instanceId, candidates },
          );
        }
        [oldPacketId] = instance.currentFrontier;
        // Retried without --packet, the adoption selects its own successor. Only a queue handoff records handed_off_from
        // (route's own packets don't), so a selected packet that is the sole successor of a packet handed off to this
        // same target, with that packet off the frontier, is that adoption again, unless the selected packet was itself
        // handed off to this target since: then its own successor is the one to adopt, below.
        const selected = oldPacketId ? this.queueRepo.getById(oldPacketId) : null;
        const original = selected?.handedOffFrom ? handoffSuccessorOf(selected.handedOffFrom) : null;
        if (original && original.successor.qitemId === oldPacketId && !instance.currentFrontier.includes(original.packet.qitemId)
          && !handoffSuccessorOf(oldPacketId)) {
          adoptionReplay(original);
          return;
        }
      }
      if (!oldPacketId) {
        throw new WorkflowProjectorError(
          "packet_not_found",
          `instance ${instance.instanceId} has no selectable frontier packet`,
          { instanceId: instance.instanceId },
        );
      }
      if (!instance.currentFrontier.includes(oldPacketId)) {
        const adopted = handoffSuccessorOf(oldPacketId);
        if (adopted && instance.currentFrontier.includes(adopted.successor.qitemId)) {
          adoptionReplay(adopted);
          return;
        }
        throw new WorkflowProjectorError(
          "packet_not_on_frontier",
          `qitem ${oldPacketId} is not in workflow instance ${instance.instanceId} frontier`,
          { instanceId: instance.instanceId, packetId: oldPacketId, frontier: instance.currentFrontier },
        );
      }
      const oldPacket = this.queueRepo.getById(oldPacketId);
      if (!oldPacket) {
        throw new WorkflowProjectorError(
          "packet_not_found",
          `frontier packet ${oldPacketId} not found`,
          { instanceId: instance.instanceId, packetId: oldPacketId },
        );
      }
      const fromSession = oldPacket.destinationSession;

      // (7) harness pin: the SAME reconciliation the projector applies
      // to explicit --next-owner overrides — an explicit route target
      // never silently defeats a declared pin.
      const specRow = this.specCache.getForInstance(instance);
      const oldBinding = this.instanceStore.getFrontierBinding(instance.instanceId, oldPacketId);
      const selectedStepId = oldBinding?.stepId ?? (instance.currentFrontier.length === 1 ? instance.currentStepId : null);
      const step =
        selectedStepId && specRow
          ? specRow.spec.steps.find((s) => s.id === selectedStepId) ?? null
          : null;
      if (step) {
        reconcileExplicitOwnerHarness(step, input.toSession, (session) =>
          nodeRuntimeOf(this.db, session),
        );
      }

      // Re-binds the frontier from the old packet to its successor: same step, version guard held, no hop bump.
      const rebindFrontier = (packetId: string) => {
        const nextFrontier = instance.currentFrontier.map((id) => id === oldPacketId ? packetId : id);
        if (oldBinding) {
          this.instanceStore.removeFrontierBinding(instance.instanceId, oldPacketId);
          this.instanceStore.bindFrontierPacket({
            instanceId: instance.instanceId,
            packetId,
            stepId: oldBinding.stepId,
            branchDrive: oldBinding.branchDrive,
            hopCount: oldBinding.hopCount,
            hopsBaseline: oldBinding.hopsBaseline,
          });
        }
        const rebound = this.instanceStore.listFrontierBindings(instance.instanceId);
        this.instanceStore.updateFrontier(instance.instanceId, nextFrontier, instance.status, {
          currentStepId: rebound.length === 1 ? rebound[0]!.stepId : rebound.length > 1 ? "clear" : "preserve",
          expectedVersion: instance.version,
        });
      };

      const adopted = handoffSuccessorOf(oldPacketId);
      if (adopted) {
        rebindFrontier(adopted.successor.qitemId);
        // The keepalive follows a live successor, and a closed one needs none.
        if (this.watchdogJobsRepo) {
          disarmWorkflowKeepalive(this.watchdogJobsRepo, instance.instanceId,
            `workflow route: adopted the queue handoff to ${input.toSession}`, oldBinding ? oldPacketId : undefined);
          if (isBlockerLive(adopted.successor.state)) {
            ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
              instanceId: instance.instanceId,
              packetId: oldBinding ? adopted.successor.qitemId : undefined,
              targetSession: input.toSession,
              registeredBySession: input.actorSession,
            });
          }
        }
        register(this.eventBus.persistWithinTransaction({
          type: "workflow.routing_table_changed",
          rigName: instance.boundRig ?? specRow?.targetRig ?? "",
          cause: "workflow_route_adopted_handoff",
          instanceId: instance.instanceId,
          stepId: selectedStepId,
          from: fromSession,
          to: input.toSession,
          // No queue transition records an adoption, so this event carries who adopted, why, and which packet it replaced.
          actorSession: input.actorSession,
          ...(input.reason ? { reason: input.reason } : {}),
          oldPacketId,
          newPacketId: adopted.successor.qitemId,
        }));
        result = {
          instanceId: instance.instanceId,
          stepId: selectedStepId,
          closedPacketId: oldPacketId,
          newPacketId: adopted.successor.qitemId,
          fromSession,
          toSession: input.toSession,
          instanceStatus: instance.status,
          adoptedHandoff: { successorState: adopted.successor.state },
        };
        return;
      }
      if (isTerminalState(oldPacket.state)) {
        throw new WorkflowProjectorError(
          "packet_already_closed",
          `frontier packet ${oldPacketId} is already ${oldPacket.state}${oldPacket.closureTarget ? ` (to ${oldPacket.closureTarget})` : ""}; route can adopt a queue handoff's successor only when routed to that same target and the handoff left exactly one successor there`,
          { instanceId: instance.instanceId, packetId: oldPacketId, state: oldPacket.state, closureTarget: oldPacket.closureTarget ?? null },
        );
      }

      // (3)+(4) close the old packet HONESTLY: handed_off_to with full
      // provenance in the transition — never a forged completion.
      const closed = this.queueRepo.updateWithinTransaction({
        qitemId: oldPacketId,
        actorSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null,
        writerRuntime: input.writerRuntime,
        viaWorkflowVerb: true,
        state: "handed-off",
        closureReason: "handed_off_to",
        closureTarget: input.toSession,
        handedOffTo: input.toSession,
        transitionNote: `workflow route: ${input.actorSession} re-routed step ${selectedStepId ?? "?"} from ${fromSession} to ${input.toSession}${input.reason ? ` — ${input.reason}` : ""}`,
      });
      register(closed.persistedEvent);

      // Recreate the SAME step for the new owner (step identity is the
      // work's continuity — the qitem id is a storage artifact of the
      // append-only design). chainOfRecord threads the lineage.
      // FULL-FIDELITY FIELD CARRY (rev1-r2 BLOCKING fold): the
      // successor IS the same work item, so it keeps the source
      // packet's priority/tier/summary/evidenceRef/targetRepo — a
      // human-gated packet (blocked on a human seat) MUST keep
      // summary + evidence_ref or the shipped human-park validator
      // rejects the repark below (human_route_fields_required) and
      // the waiting-on-human class — the one route most exists for —
      // becomes un-routable.
      const routedPacketId = newQitemId();
      const created = this.queueRepo.createWithinTransaction({
        qitemId: routedPacketId,
        sourceSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null,
        writerRuntime: input.writerRuntime,
        destinationSession: input.toSession,
        body: withWorkflowContinuation({
          binding: instance.lifecycleBinding,
          library: this.guidanceLibrary,
          body: oldPacket.body,
          instanceId: instance.instanceId,
          packetId: routedPacketId,
          ownerSession: input.toSession,
          step: step ?? undefined,
          contextRefs: specRow?.spec.context_refs,
        }),
        priority: oldPacket.priority ?? "routine",
        tier: oldPacket.tier ?? "mode2",
        // OPR.0.4.6.WF5 (rev1-r2 B1 fold): the successor IS the same work
        // item — tags carry over (+ re-route; the queue keeps human-alert only
        // on an alert-worthy create, which humanAlert below restores) so a routed class-(c)
        // gate item keeps its exception identity on the live frontier
        // packet (workflow-exception/step:/exception:human_gate_trip/
        // occurrence:<ORIGINAL gate packet id> — the occurrence is the
        // EPISODE, which route does not end; chainOfRecord links the
        // packet lineage). The WF-3 full-fidelity-carry lesson, extended
        // to the tag dimension.
        tags: Array.from(
          new Set([
            ...(oldPacket.tags ?? []),
            "workflow",
            "re-route",
            `workflow:${instance.workflowName}`,
            `instance:${instance.instanceId}`,
          ]),
        ),
        chainOfRecord: [oldPacketId],
        summary: oldPacket.summary ?? undefined,
        evidenceRef: oldPacket.evidenceRef ?? undefined,
        evidenceRefRoots: oldPacket.evidenceRefRoots,
        targetRepo: oldPacket.targetRepo ?? undefined,
        // An alert-worthy item (a failed step's approval) stays alert-worthy when it's routed to a person.
        ...((oldPacket.tags ?? []).includes(HUMAN_ALERT_TAG) && this.queueRepo.isPersonAddress(input.toSession) ? { humanAlert: true } : {}),
      });
      register(created.persistedEvent);
      nudgeTo = { qitemId: created.qitemId, session: created.destinationSession, nudge: created.nudge };
      // P34 (site :992): stage the re-routed packet's wake intent in the same
      // transaction that closed the old frontier packet.
      this.queueRepo.stageHandoffWake(
        created.qitemId,
        input.actorSession,
        created.destinationSession,
        input.identityProvenance ?? null,
        created.nudge,
      );

      // A parked (waiting) frontier packet keeps its park on the
      // successor — route changes the owner, never the recorded state.
      // OPR.0.5.1 slice-51-06 D2: summary/evidenceRef are NOT re-supplied
      // here. The create above (create-side carry) already put them on the
      // successor, and validateHumanPark evaluates the EFFECTIVE values
      // (input ?? item), so a human re-park still validates from the
      // carried fields. Re-supplying them made this a non-park metadata
      // update, which the D2 guard rejects for a NON-human blocker —
      // rolling back a valid route with HTTP 500. Dropping the redundant
      // re-submission keeps the metadata (from create) without tripping D2.
      if (oldPacket.state === "blocked" && oldPacket.blockedOn) {
        const reparked = this.queueRepo.updateWithinTransaction({
          qitemId: created.qitemId,
          actorSession: input.actorSession,
          identityProvenance: input.identityProvenance ?? null,
          writerRuntime: input.writerRuntime,
          state: "blocked",
          closureReason: "blocked_on",
          closureTarget: oldPacket.blockedOn,
          blockedOn: oldPacket.blockedOn,
          transitionNote: `workflow route: park preserved (${oldPacket.blockedOn})`,
          wakeAfterSeconds: step?.re_present_after_seconds,
          wakeMaxSeconds: step?.re_present_max_seconds,
          wakeMessage:
            step?.re_present_after_seconds !== undefined
              ? workflowWaitWakeMessage({
                  spec: specRow!.spec,
                  instance,
                  step,
                  packetId: routedPacketId,
                  ownerSession: input.toSession,
                })
              : undefined,
        });
        register(reparked.persistedEvent);
      }

      // (2)+(5)+(7) frontier REBIND: same step, new packet, version
      // guard held; NO hop bump (not an advance).
      rebindFrontier(created.qitemId);

      // Keepalive re-target IN-TXN (arch n3: covers route's lost-nudge
      // window — the armed job re-nudges the new owner).
      if (this.watchdogJobsRepo) {
        disarmWorkflowKeepalive(
          this.watchdogJobsRepo,
          instance.instanceId,
          `workflow route: re-targeted to ${input.toSession}`,
          oldBinding ? oldPacketId : undefined,
        );
        ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
          instanceId: instance.instanceId,
          packetId: oldBinding ? created.qitemId : undefined,
          targetSession: input.toSession,
          registeredBySession: input.actorSession,
        });
      }

      // (6) the shipped event shape {rigName, cause} extended ADDITIVELY.
      register(
        this.eventBus.persistWithinTransaction({
          type: "workflow.routing_table_changed",
          // OPR.0.4.6.FAC1 (display-only): the instance's actual bound
          // rig wins over the spec's default label.
          rigName: instance.boundRig ?? specRow?.targetRig ?? "",
          cause: "workflow_route",
          instanceId: instance.instanceId,
          stepId: selectedStepId,
          from: fromSession,
          to: input.toSession,
        }),
      );

      result = {
        instanceId: instance.instanceId,
        stepId: selectedStepId,
        closedPacketId: oldPacketId,
        newPacketId: created.qitemId,
        fromSession,
        toSession: input.toSession,
        instanceStatus: instance.status,
      };

      // P34 (site :992): the W1 seam, LAST statement of this transaction. Route
      // always closes the old frontier packet terminally (handed-off) and always
      // creates its successor, so the pairing here is unconditional.
      this.queueRepo.assertTerminalClosureHasIntent(oldPacketId, created.qitemId, created.nudge);
    }));
    if (nudgeTo) {
      const n = nudgeTo as { qitemId: string; session: string; nudge: boolean | undefined };
      // P34: shared staged-intent delivery (see the resume path above).
      await this.queueRepo.deliverWakeForSuccessor(n.qitemId, n.session, n.nudge, input.actorSession);
    }
    return result;
  }

  /**
   * Continue: idempotent inspector for the current frontier of an
   * instance. v1 is read-only — returns the current state. POC's
   * mechanical advance is folded into project() for v1; continue() is
   * the audit/inspect entrypoint.
   */
  continue(instanceId: string, options: { fullHistory?: boolean } = {}): {
    instance: WorkflowInstanceWithDeadline;
    trail: WorkflowStepTrailEntry[];
    trailCompleteness: "complete" | "recent";
    guidance: ReturnType<WorkflowRuntime["guidance"]>;
    reconciliation: ReturnType<typeof inspectGraph>;
    frontier: ReturnType<WorkflowRuntime["inspect"]>["frontier"];
    failures: ReturnType<WorkflowRuntime["inspect"]>["failures"];
    unknowns: string[];
    boundaryObligations: LifecycleObligation[];
  } {
    const instance = this.instanceStore.getByIdOrThrow(instanceId);
    // The default's order either way. One row past the 50 shows whether the default cut anything;
    // a negative LIMIT is SQLite's "no limit".
    const read = this.trailLog.listForInstance(instanceId, options.fullHistory ? -1 : 51);
    const cut = !options.fullHistory && read.length > 50;
    const trail = cut ? read.slice(0, 50) : read;
    const inspected = this.inspect(instanceId);
    return {
      instance: this.withDeadline(instance),
      trail,
      trailCompleteness: cut ? "recent" : "complete",
      guidance: this.guidance(instanceId),
      reconciliation: this.inspectGraph(instanceId),
      frontier: inspected.frontier,
      failures: inspected.failures,
      unknowns: inspected.unknowns,
      boundaryObligations: inspected.boundaryObligations,
    };
  }

  /**
   * OPR.0.4.6.WF1 FR-2 COMPLETION FIXBACK (build-vs-ratified-AC debt):
   * the ratified FR-2 AC requires the
   * stuck classification to be "queryable via list/show/trace … with
   * the evidence (step, owner, deadline, age)". The merged WF-1 build
   * surfaced it only through the boot sweep + keepalive nudges; this
   * closes the queryability clause by deriving the SAME evaluator
   * verdict (one threshold home — workflow-deadline.ts) at read time.
   *
   * DERIVED, NEVER STORED: recomputed per read from (instance,
   * frontier packets, now) — a normal re-projection self-clears it,
   * exactly like every other evaluator consumer. Exposes the FULL
   * classification tuple (state + evidence{step, owner, anchor,
   * anchorAt, overdueBySeconds, ageSeconds}) so BOTH consumers (WF-3's
   * status rollup and WF-5's FR-3 ▲ source) read one shape — no
   * boolean flattening, no second path.
   */
  deadlineFor(instance: WorkflowInstance): WorkflowDeadlineVerdict {
    const packets = instance.currentFrontier
      .map((id) => this.queueRepo.getById(id))
      .filter((p): p is NonNullable<typeof p> => p != null);
    return evaluateStepDeadline(instance, packets, this.now());
  }

  /** The additive read enrichment consumed by list/show/trace routes. */
  withDeadline(instance: WorkflowInstance): WorkflowInstanceWithDeadline {
    return { ...instance, deadline: this.deadlineFor(instance) };
  }

  /** List instances (optionally filtered) with the deadline verdict attached. */
  listInstancesWithDeadline(
    status?: "active" | "waiting" | "completed" | "failed" | "aborted",
    filters?: Omit<Parameters<WorkflowInstanceStore["listFiltered"]>[0], "status">,
  ): WorkflowInstanceWithInspection[] {
    const rows = filters ? this.instanceStore.listFiltered({ ...filters, status }) : status ? this.instanceStore.listByStatus(status) : this.instanceStore.listAll();
    return this.withInspection(rows);
  }

  /** #5295: how many instances match, by status, and full rows for only those not completed or aborted. A finished instance
   *  has no deadline to miss and no failure to resume, so a caller asking what needs attention needs only its count. */
  listUnfinishedWithCounts(
    filters: Parameters<WorkflowInstanceStore["listFiltered"]>[0],
  ): { counts: WorkflowInstanceCounts; instances: WorkflowInstanceWithInspection[] } {
    return {
      counts: this.instanceStore.countByStatus(filters),
      instances: this.withInspection(this.instanceStore.listFiltered({ ...filters, unfinishedOnly: true })),
    };
  }

  private withInspection(rows: WorkflowInstance[]): WorkflowInstanceWithInspection[] {
    return rows.map((row) => {
      const inspected = this.inspect(row.instanceId);
      return {
        ...this.withDeadline(row),
        frontierPackets: inspected.frontier,
        failureOccurrences: inspected.failures,
        unknowns: inspected.unknowns,
        boundaryObligations: inspected.boundaryObligations,
      };
    });
  }
}

/** WorkflowInstance + the derived FR-2 deadline verdict (additive read shape). */
export type WorkflowInstanceWithDeadline = WorkflowInstance & {
  deadline: WorkflowDeadlineVerdict;
};

export type WorkflowInstanceWithInspection = WorkflowInstanceWithDeadline & {
  frontierPackets: ReturnType<WorkflowRuntime["inspect"]>["frontier"];
  failureOccurrences: ReturnType<WorkflowRuntime["inspect"]>["failures"];
  boundaryObligations: LifecycleObligation[];
  unknowns: string[];
};

function workflowInstantiateBody(input: {
  binding?: GuidanceInput["binding"];
  library?: GuidanceInput["library"];
  spec: Pick<WorkflowSpec, "id" | "version" | "context_refs">;
  instanceId: string;
  entryStep: WorkflowStepSpec;
  rootObjective: string;
  gate?: GateCompileResult | null;
  packetId: string;
  ownerSession: string;
}): string {
  const lines = [
    `### Workflow entry: ${input.spec.id}@${input.spec.version} step ${input.entryStep.id}`,
    "",
    `Workflow instance: ${input.instanceId}`,
    `Entry step: ${input.entryStep.id} (${input.entryStep.actor_role})`,
    "",
    `Root objective: ${input.rootObjective}`,
  ];
  if (input.gate) {
    lines.push(
      "",
      `Gate: ${input.gate.kind === "human" ? "human sign-off" : "handler-role check"} — the workflow is PARKED (waiting) until this item is resolved/closed; the flow then continues from this step.`,
    );
    if (input.gate.kind === "human") lines.push(...workflowHumanGateGuidance(input.gate.parkOn!));
    if (input.gate.summary) lines.push(`Ask: ${input.gate.summary}`);
    if (input.gate.evidenceRef) lines.push(`Evidence: ${input.gate.evidenceRef}`);
  }
  if (input.entryStep.objective) {
    lines.push("", `Step objective: ${input.entryStep.objective}`);
  }
  return withWorkflowContinuation({
    body: lines.join("\n"),
    contextRefs: input.spec.context_refs,
    binding: input.binding,
    library: input.library,
    instanceId: input.instanceId,
    packetId: input.packetId,
    ownerSession: input.ownerSession,
    step: input.entryStep,
  });
}

export {
  WorkflowInstanceError,
  WorkflowProjectorError,
  WorkflowSpecError,
};
