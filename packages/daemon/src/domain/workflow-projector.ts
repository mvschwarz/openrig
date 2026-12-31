import { physicalSessionName } from "./session-registry.js";
import { workflowRunSummary } from "./workflow-run-title.js";
import { readWorkflowGuidance, type GuidanceInput } from "./workflow-guidance.js";
// PL-004 Phase D: workflow projector — transactional-scribe contract.
//
// LOAD-BEARING. The single most important Phase D contract.
//
// Per PRD § L4 + audit row 16: every code path that closes a
// `workflow_instances.current_frontier` qitem AND every code path that
// creates the next-step qitem MUST happen inside the SAME daemon-managed
// transaction. If two separate transactions can be observed, that is a
// contract violation. Lost handoffs are impossible by design.
//
// Composition (one db.transaction):
//   1. Verify spec + instance + current packet are consistent.
//   2. Resolve next step from spec (one-hop default per PRD).
//   3. Update queue_items: close current packet (handoff/waiting/done).
//   4. Create next-step queue item via QueueRepository.createWithinTransaction.
//   5. Append workflow_step_trails entry with prior + next ids.
//   6. Update workflow_instances frontier + status.
//   7. Persist workflow.* events (step_closed, next_qitem_projected, completed).
//
// All in one db.transaction. If any step throws, all rollback. After
// commit, fan out events to subscribers + nudge next owner.

import { workflowPlanningContext } from "./workflow-planning-context.js";
import type Database from "better-sqlite3";
import type { EventBus } from "./event-bus.js";
import type { QueueRepository } from "./queue-repository.js";
import type { PersistedEvent } from "./types.js";
import type { WorkflowInstanceStore } from "./workflow-instance-store.js";
import type { WorkflowSpecCache } from "./workflow-spec-cache.js";
import type { WorkflowStepTrailLog } from "./workflow-step-trail-log.js";
import type {
  WorkflowExitKind,
  WorkflowInstance,
  WorkflowSpec,
  WorkflowStepSpec,
} from "./workflow-types.js";
import { exceedsMaxHops, MAX_HOPS_BASELINE_V1 } from "./workflow-deadline.js";
import { isHumanSeatSession } from "@openrig/work-rules/human-route-enforcer";
import { selectRoleSeat } from "./workflow-role-resolver.js";
import {
  roleResolutionContext,
  tryResolveRoleByCapability,
  type RoleResolutionContext,
} from "./workflow-role-context.js";
import { packetScopeTags } from "./workflow-scope.js";
import { classifyFailureOccurrence, classifyGateTrip, workflowExceptionTags } from "./workflow-exception.js";
import { isTerminalState, newQitemId, QueueRepositoryError } from "./queue-repository.js";
import { resolveExceptionRoute } from "./workflow-exception-router.js";
import { workflowHumanDestination, type WorkflowHumanDestination } from "./workflow-human-destination.js";
import type { WatchdogJobsRepository } from "./watchdog-jobs-repository.js";
import {
  disarmWorkflowKeepalive,
  ensureWorkflowKeepaliveArmed,
} from "./workflow-keepalive-arming.js";
import { requiredLifecycleSteps } from "./lifecycle-obligations.js";
import { shellQuote } from "../adapters/shell-quote.js";
import * as path from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import { readProofSubject, resolveProofScope, type ProofSubjectRead } from "./proof/judgments.js";

const WORKFLOW_CONTEXT_SHORTCUT =
  "Context: this workflow packet is a shortcut, not the whole story; inspect additional project, mission, and receipt evidence before choosing an authored exit.";

/** One occurrence-bound action, shared by packet bodies, authored wait wakes and the execution view.
 * A step the lifecycle binding requires names the receipt its close needs. */
export function renderWorkflowProjectCommand(input: {
  instanceId: string;
  packetId: string;
  step?: Pick<WorkflowStepSpec, "acceptance"> & { id?: string };
  binding?: Record<string, unknown> | null;
}): string {
  const receiptRequired = input.step?.id !== undefined && requiredLifecycleSteps(input.binding ?? null).includes(input.step.id);
  const base = `rig workflow project --instance ${input.instanceId} --current-packet ${input.packetId} --exit <handoff|waiting|done|failed>${receiptRequired ? " --evidence-ref <agent-judged-receipt>" : ""}`;
  const acceptance = input.step?.acceptance;
  if (!acceptance) return base;
  const verdict = acceptance.verdicts.length === 1
    ? acceptance.verdicts[0]!
    : `<${acceptance.verdicts.join("|")}>`;
  return `${base} --acceptance-candidate ${shellQuote(acceptance.candidate)} --acceptance-verdict ${shellQuote(verdict)} --acceptance-evidence-ref ${shellQuote(acceptance.evidence_ref)}`;
}

function workflowMethodLines(input: GuidanceInput): string[] {
  const guidance = readWorkflowGuidance(input);
  return guidance.state === "unselected" ? [] : guidance.lines;
}

/** Refreshes guidance when a packet is recreated (route/resume) instead of
 * carrying a stale packet id or owner forward in copied body text. */
export function withWorkflowContinuation(input: {
  body: string;
  contextRefs?: string[];
  binding?: GuidanceInput["binding"];
  library?: GuidanceInput["library"];
  instanceId: string;
  packetId: string;
  ownerSession: string;
  step?: Pick<WorkflowStepSpec, "acceptance"> & { id?: string };
}): string {
  const lines = input.body
    .split("\n")
    .filter((line) => !line.startsWith("Continuation: ") && !line.startsWith("Workflow plan: ") && !line.startsWith("Workflow method: ") && line !== WORKFLOW_CONTEXT_SHORTCUT && !(input.contextRefs && line.startsWith("Context reference: ")));
  while (lines.at(-1) === "") lines.pop();
  return [
    ...lines,
    "",
    ...workflowPlanningContext(input.contextRefs, input.instanceId),
    ...workflowMethodLines({...input, stepId: input.step?.id}),
    ...(input.contextRefs ?? []).map((ref) => `Context reference: ${ref}`),
    `Continuation: ${renderWorkflowProjectCommand(input)}`,
    WORKFLOW_CONTEXT_SHORTCUT,
  ].join("\n");
}

export function workflowWaitWakeMessage(input: {
  spec: WorkflowSpec;
  instance: WorkflowInstance;
  step: WorkflowStepSpec;
  packetId: string;
  ownerSession: string;
}): string {
  return [
    `Workflow wait re-presentation (blocker progress or reminder): ${input.spec.id}@${input.spec.version} instance ${input.instance.instanceId} step ${input.step.id}.`,
    `You still own the same frontier packet ${input.packetId}. Read it and inspect current evidence before choosing an authored exit.`,
    ...(input.step.objective ? [`Objective: ${input.step.objective}`] : []),
    ...workflowPlanningContext(input.spec.context_refs, input.instance.instanceId),
    ...(input.spec.context_refs ?? []).map((ref) => `Context reference: ${ref}`),
    `Continuation: ${renderWorkflowProjectCommand({ ...input, instanceId: input.instance.instanceId, binding: input.instance.lifecycleBinding })}`,
    WORKFLOW_CONTEXT_SHORTCUT,
  ].join("\n");
}

/**
 * OPR.0.4.6.WF2 FR-2: canonical-session → node runtime column lookup
 * (the harness-pin reconciliation source). Latest session row wins
 * (the node-inventory join discipline). null = not a managed node.
 * Shared by the projector (projection-time pins) and the runtime
 * facade (instantiate-time static pin checks).
 */
export function nodeRuntimeOf(db: Database.Database, session: string): string | null {
  session = physicalSessionName(db, session);
  const row = db
    .prepare(
      `SELECT n.runtime FROM nodes n
         JOIN sessions s ON s.node_id = n.id
        WHERE s.session_name = ?
        ORDER BY s.id DESC LIMIT 1`,
    )
    .get(session) as { runtime: string | null } | undefined;
  return row?.runtime ?? null;
}

export class WorkflowProjectorError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkflowProjectorError";
  }
}

/** A step about to be projected: its gate, owner and the packet id it will get. */
export interface SuccessorPlan { step: WorkflowStepSpec; gate: GateCompileResult | null; owner: string; packetId: string }
/** A projected step's packet, for the frontier and the post-commit wake. */
export interface ProjectedSuccessor { qitemId: string; step: WorkflowStepSpec; owner: string; nudge: boolean | undefined; blocked: boolean }

export interface ProjectStepInput {
  instanceId: string;
  /** The qitem being closed (must be in instance.currentFrontier). */
  currentPacketId: string;
  /** What kind of exit closes this packet. */
  exit: WorkflowExitKind;
  /** Free-form closure result text (POC: --result). */
  resultNote?: string;
  /** For waiting exits: the blocker reference (qitem id, gate name). */
  blockedOn?: string;
  /** Operator-supplied evidence for the closure record (audit). */
  closureEvidence?: Record<string, unknown>;
  /** The agent that projected the step: the caller, derived from its transport identity when it has one. */
  actorSession: string;
  /** How actorSession was known (the P21 era-stamp), recorded on the queue rows this projection writes. */
  identityProvenance?: string | null;
  writerRuntime?: string;
  /**
   * Optional explicit override for the next-step destination session.
   * When omitted, the projector resolves from the next step's
   * actor_role + role.preferred_targets[]. Required when no
   * preferred_targets are declared OR none are operator-resolvable.
   */
  nextOwnerSession?: string;
}

export interface ProjectStepResult {
  /** Current advisory coverage of the closing step's opted-in subject; never persisted as a decision. */
  proofSubject?: ProofSubjectRead;
  instance: WorkflowInstance;
  closurePriorPacketId: string;
  closureReason: WorkflowExitKind;
  /** null on terminal closures (waiting / done / failed / no-successor). */
  nextQitemId: string | null;
  /** null on terminal closures. */
  nextOwnerSession: string | null;
  /** null on terminal closures. */
  nextStepId: string | null;
  /** All packets/steps projected by a dependency-graph advance. */
  nextQitemIds?: string[];
  nextStepIds?: string[];
  /** Composite fired events (step_closed + optional next_qitem_projected + optional completed). */
  emittedEventTypes: string[];
  /**
   * OPR.0.4.6.WF1 FR-5: true when this call was an ABSORBED
   * waiting-replay — an exact full-closure-intent duplicate of the
   * stored decision. Zero writes happened; the stored first outcome is
   * what this result reflects.
   */
  absorbedReplay?: boolean;
  /** Non-fatal notices for the caller, such as projecting a packet another seat owns. */
  advisories?: string[];
}

/** The projector's own trail record for a projection whose frontier packet the queue had already closed (an ordinary
 *  queue handoff moved the work on): the caller's whole intent, the queue state found and the next packets. The exit and
 *  next hop were recorded on the workflow, and the queue row wasn't written. project() never stores a caller's value
 *  for this key, so only the projector writes it. */
const QUEUE_ROW_ALREADY_CLOSED = "queue_row_already_closed";
/** The projector's own trail record of a dependency-graph completion's result note (null without one), kept so a join
 *  released later gets it. The projector writes it on every done or handoff, so a caller's evidence never supplies it. */
const COMPLETION_RESULT_NOTE = "completion_result_note";
type QueueRowAlreadyClosed = {
  state: string; exit: WorkflowExitKind; actor: string; result_note: string | null; blocked_on: string | null;
  next_owner: string | null; evidence: Record<string, unknown> | null; next_qitem_ids: string[]; next_step_ids: string[];
  /** The owner each next packet was projected to, as resolved then (absent from a record written before it was kept). */
  next_owners?: string[];
};

function alreadyClosedRecord(input: ProjectStepInput, state: string, nextQitemIds: string[], nextStepIds: string[],
  nextOwners: string[]): QueueRowAlreadyClosed {
  return { state, exit: input.exit, actor: input.actorSession, result_note: input.resultNote ?? null,
    blocked_on: input.blockedOn ?? null, next_owner: input.nextOwnerSession ?? null, evidence: input.closureEvidence ?? null,
    next_qitem_ids: nextQitemIds, next_step_ids: nextStepIds, next_owners: nextOwners };
}

/** The record, when the trail evidence holds a well-formed one; anything else reads as none. */
function readAlreadyClosedRecord(evidence: Record<string, unknown> | null | undefined): QueueRowAlreadyClosed | null {
  const value = evidence?.[QUEUE_ROW_ALREADY_CLOSED];
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const text = (v: unknown): v is string => typeof v === "string";
  const textOrNull = (v: unknown) => v === null || text(v);
  const ids = (v: unknown) => Array.isArray(v) && v.every(text);
  const objectOrNull = (v: unknown) => v === null || (typeof v === "object" && !Array.isArray(v));
  return text(r.state) && isTerminalState(r.state) && text(r.exit) && text(r.actor) && textOrNull(r.result_note)
    && textOrNull(r.blocked_on) && textOrNull(r.next_owner) && objectOrNull(r.evidence) && ids(r.next_qitem_ids)
    && ids(r.next_step_ids) && (r.next_owners === undefined || ids(r.next_owners)) ? r as unknown as QueueRowAlreadyClosed : null;
}

/** The caller repeats the recorded projection exactly: the same exit, actor, result note, blocker, next owner and evidence. */
function sameIntent(record: QueueRowAlreadyClosed, input: ProjectStepInput): boolean {
  return record.exit === input.exit && record.actor === input.actorSession && record.result_note === (input.resultNote ?? null)
    && record.blocked_on === (input.blockedOn ?? null) && record.next_owner === (input.nextOwnerSession ?? null)
    && isDeepEqual(record.evidence, input.closureEvidence ?? null);
}

function alreadyClosedNotice(packetId: string, state: string, exit: WorkflowExitKind): string {
  return `packet ${packetId} was already ${state} in the queue, so the ${exit} exit was recorded on the workflow without writing its queue row`;
}

export class WorkflowProjector {
  constructor(
    private readonly db: Database.Database,
    private readonly eventBus: EventBus,
    private readonly queueRepo: QueueRepository,
    private readonly instanceStore: WorkflowInstanceStore,
    private readonly trailLog: WorkflowStepTrailLog,
    private readonly specCache: WorkflowSpecCache,
    private readonly now: () => Date = () => new Date(),
    /** OPR.0.4.6.WF1 FR-3: optional — arms/disarms packet or legacy-instance keepalives in-txn. */
    private readonly watchdogJobsRepo?: WatchdogJobsRepository,
    /** OPR.0.4.6.WF5 FR-2: the maturity-dial inputs, injected at startup
     *  (the validateRig precedent — the projector never reads config
     *  itself). hostDefault is read LIVE per exception (dial flips apply
     *  to future items only). Absent = engine defaults (orchestrator-
     *  first chain with registered-human selection). */
    private readonly exceptionDial?: {
      hostDefault: () => "orchestrator" | "human_only" | null;
      humanFallbackSeat: WorkflowHumanDestination;
    },
    private readonly guidanceLibrary?: GuidanceInput["library"],
  ) {}

  private nodeRuntimeOf(session: string): string | null {
    return nodeRuntimeOf(this.db, session);
  }

  /**
   * Close the current packet AND create/project the next-step packet
   * IN THE SAME TRANSACTION. The load-bearing transactional-scribe
   * call site.
   */
  async project(input: ProjectStepInput): Promise<ProjectStepResult> {
    // The already-closed record's key is the projector's own: a value a caller supplies for it isn't stored or trusted.
    const evidence = input.closureEvidence;
    if (!evidence || !(QUEUE_ROW_ALREADY_CLOSED in evidence)) return this.projectStep(input);
    const { [QUEUE_ROW_ALREADY_CLOSED]: _reserved, ...callerEvidence } = evidence;
    const result = await this.projectStep({ ...input, closureEvidence: callerEvidence });
    return { ...result, advisories: [...(result.advisories ?? []),
      `closure evidence key ${QUEUE_ROW_ALREADY_CLOSED} is the projector's own, so the value supplied for it wasn't stored`] };
  }

  private async projectStep(input: ProjectStepInput): Promise<ProjectStepResult> {
    const instance = this.instanceStore.getByIdOrThrow(input.instanceId);
    // The same whole intent again on a packet that was already closed when it was projected: report that projection.
    const replay = this.alreadyClosedReplay(instance, input);
    if (replay) return replay;
    if (instance.status !== "active" && instance.status !== "waiting") {
      throw new WorkflowProjectorError(
        "instance_not_active",
        `workflow instance ${instance.instanceId} has status ${instance.status}; only active|waiting instances accept project`,
        { instanceId: instance.instanceId, status: instance.status },
      );
    }
    if (!instance.currentFrontier.includes(input.currentPacketId)) {
      throw new WorkflowProjectorError(
        "packet_not_on_frontier",
        `qitem ${input.currentPacketId} is not in workflow instance ${instance.instanceId} frontier ${JSON.stringify(instance.currentFrontier)}; either the packet is already closed or belongs to a different instance`,
        { instanceId: instance.instanceId, currentPacketId: input.currentPacketId, frontier: instance.currentFrontier },
      );
    }
    const specRow = this.specCache.getForInstance(instance);
    if (!specRow) {
      throw new WorkflowProjectorError(
        "spec_not_cached",
        `workflow spec ${instance.workflowName}@${instance.workflowVersion} is not in the spec cache. Re-register its file (touch it in the workflows folder for the next scan, or instantiate it by path) to refresh the cache.`,
        { workflowName: instance.workflowName, workflowVersion: instance.workflowVersion },
      );
    }
    const spec = specRow.spec;

    // Look up the qitem being closed to identify the current step.
    const currentPacket = this.queueRepo.getById(input.currentPacketId);
    if (!currentPacket) {
      throw new WorkflowProjectorError(
        "packet_not_found",
        `qitem ${input.currentPacketId} not found in queue_items`,
        { currentPacketId: input.currentPacketId },
      );
    }
    // R2 fix (guard blocker 1): read durable current_step_id from instance
    // rather than inferring "last_trail_step + 1". Reused-frontier packets
    // (waiting then resume) now correctly resume the SAME step.
    const packetBinding = this.instanceStore.getFrontierBinding(instance.instanceId, input.currentPacketId);
    const currentStep = packetBinding
      ? spec.steps.find((step) => step.id === packetBinding.stepId) ?? null
      : instance.currentFrontier.length === 1
        ? resolveCurrentStep(spec, instance)
        : null;
    if (!currentStep) {
      throw new WorkflowProjectorError(
        "current_step_unknown",
        `workflow instance ${instance.instanceId} has no resolvable current step (current_step_id=${JSON.stringify(instance.currentStepId)}). The instance may be in a terminal state, or the spec ${spec.id}@${spec.version} may have changed shape mid-instance.`,
        { instanceId: instance.instanceId, currentStepId: instance.currentStepId, frontier: instance.currentFrontier },
      );
    }

    // R2 fix (guard blocker 2): enforce currentStep.allowed_exits at
    // projection time. POC contract: an exit not in the step's
    // allowed_exits is rejected with a structured error and NO state
    // mutation. Validation happens BEFORE any side effect (queue close,
    // trail append, frontier update, event persist). When allowed_exits
    // is omitted on the step, no enforcement (operator opted out at
    // spec authoring time).
    if (
      currentStep.allowed_exits &&
      currentStep.allowed_exits.length > 0 &&
      !currentStep.allowed_exits.includes(input.exit)
    ) {
      throw new WorkflowProjectorError(
        "exit_not_allowed",
        `step "${currentStep.id}" allows exits ${JSON.stringify(currentStep.allowed_exits)}; got "${input.exit}". Either close with a permitted exit, or amend the spec.`,
        {
          instanceId: instance.instanceId,
          stepId: currentStep.id,
          attemptedExit: input.exit,
          allowedExits: currentStep.allowed_exits,
        },
      );
    }

    // Project profile receipts are agent-authored references. Presence is mechanical;
    // the daemon neither reads the referenced prose nor decides its substance.
    if (requiredLifecycleSteps(instance.lifecycleBinding).includes(currentStep.id) &&
        (input.exit === "done" || input.exit === "handoff")) {
      const receipt = input.closureEvidence?.evidence_ref;
      if (typeof receipt !== "string" || receipt.trim() === "") {
        throw new WorkflowProjectorError("lifecycle_receipt_required",
          `Boundary step "${currentStep.id}" needs an agent-judged receipt. Supply --evidence-ref; a terminal queue row is not acceptance.`,
          { stepId: currentStep.id, instanceId: instance.instanceId });
      }
    }

    const proofSubject = validateAcceptance(currentStep, input, instance, specRow.sourcePath);

    // A frontier packet an ordinary queue handoff already closed: the queue refuses closing it again, and its history
    // stays as recorded. The exit and next hop are still recorded on the workflow; only this row isn't written.
    const alreadyClosed = isTerminalState(currentPacket.state) ? currentPacket.state : null;

    const unansweredHumanGate =
      (input.exit === "done" || input.exit === "handoff") &&
      currentStep.gate && isHumanSeatSession(currentStep.gate.target) &&
      currentPacket.state === "blocked" && currentPacket.blockedOn === currentStep.gate.target
        ? `Packet ${input.currentPacketId} is still blocked on ${currentStep.gate.target}; advancing past an unanswered human gate. This transition does not record their consent.`
        : undefined;

    // A declared dependency graph opts into the S06 packet-addressed
    // executor. Legacy specs keep the mature serial scribe below exactly.
    if (spec.steps.some((step) => step.depends_on !== undefined)) {
      if (!packetBinding) {
        throw new WorkflowProjectorError(
          "frontier_binding_indeterminate",
          `workflow instance ${instance.instanceId} has a dependency graph but frontier packet ${input.currentPacketId} has no unique step binding; refusing to infer from current_step_id`,
          { instanceId: instance.instanceId, currentPacketId: input.currentPacketId },
        );
      }
      const result = await this.projectDependencyGraph({
        input,
        instance,
        spec,
        currentStep,
        packetBinding,
        currentOwnerSession: currentPacket.destinationSession,
        unansweredHumanGate,
        alreadyClosed,
      });
      return { ...result, ...(proofSubject ? { proofSubject } : {}) };
    }

    // Determine next step (one-hop default; multi-hop is graduation).
    // OPR.0.4.6.WF2 FR-1: the recorded exit participates — a MAPPED exit
    // resolves to its branch target (deterministic: same (spec, step,
    // exit) → same target); unmapped exits fall through to the exact
    // structural semantics shipped today.
    const branchTargetId = currentStep.next_hop?.on?.[input.exit];
    const branchRouted = branchTargetId !== undefined;
    const nextStep = resolveNextStep(spec, currentStep, input.exit);
    if (branchRouted && !nextStep) {
      // Validator guarantees branch targets exist at validate/instantiate;
      // this guards a stale cached spec drifting under a live instance.
      throw new WorkflowProjectorError(
        "branch_target_missing",
        `step "${currentStep.id}" maps exit "${input.exit}" to step "${branchTargetId}" but the spec ${spec.id}@${spec.version} has no such step. Re-validate the spec file.`,
        { instanceId: instance.instanceId, stepId: currentStep.id, exit: input.exit, branchTargetId },
      );
    }
    // A route happens on a structural handoff OR any branch-mapped exit
    // (the ONE WF-2 engine extension: language-driven routing through
    // the same transactional scribe).
    const willRoute = branchRouted || input.exit === "handoff";

    // FR-5 (G3): the waiting-replay ABSORPTION check. `waiting`
    // deliberately KEEPS the closed packet on the frontier, so a replayed waiting
    // project passes the frontier guard — before this slice it
    // double-wrote the trail. Absorption closes the hole under the
    // guard-ratified FULL CLOSURE-INTENT IDENTITY (G-WF1-1): the replay
    // is absorbed (ZERO writes, the stored first outcome returned) ONLY
    // when EVERY field that can change observable queue/trail/decision
    // state matches the stored decision exactly. ANY mismatch is a NEW
    // legitimate decision (re-park-with-new-reason) recorded honestly
    // through the normal write path below — never absorbed, never
    // rejected. Terminal-exit replays stay the distinct frontier 409
    // above (FR-1c).
    if (input.exit === "waiting" && instance.status === "waiting") {
      const absorbed = matchesStoredWaitingDecision(
        instance,
        input,
        currentStep.id,
        this.trailLog,
      );
      if (absorbed) {
        return {
          instance,
          closurePriorPacketId: input.currentPacketId,
          closureReason: "waiting",
          nextQitemId: null,
          nextOwnerSession: null,
          nextStepId: null,
          emittedEventTypes: [],
          absorbedReplay: true,
          ...(proofSubject ? { proofSubject } : {}),
        };
      }
    }

    // FR-6 (G4): enforce loop_guards.max_hops at projection time — this
    // makes migration 034's "enforced at projection time" comment TRUE.
    // A handoff that would exceed the guard is converted into an HONEST
    // structured failure: the packet still closes (BR-3 shapes), the
    // instance fails with the guard named in trail + event evidence,
    // and no next qitem is minted — never an unbounded hop loop, never
    // a silent stop, never a parked potato. The owner's requested exit
    // was validated against allowed_exits ABOVE; the conversion below
    // is engine-authored (guard enforcement), not an owner exit, so it
    // deliberately bypasses allowed_exits.
    // The comparison runs against an EFFECTIVE BASELINE (arch N1):
    // v1 pins baseline = MAX_HOPS_BASELINE_V1 (0); WF-5 FR-4's resume
    // later amends the baseline so each redrive gets one bounded window.
    // OPR.0.4.6.WF2: the guard fires on ANY route (structural handoff OR
    // a branch-mapped exit) — branch edges create the canonical
    // remediation cycles, and an advance is an advance. Guard precedence
    // is BEFORE branch resolution takes effect: a tripped guard is a
    // terminal honest failure, never a routed branch.
    const maxHops = spec.loop_guards?.max_hops;
    // OPR.0.4.6.WF5 FR-4 (the livelock rail): the baseline is the
    // instance's recorded hops_baseline — 0 for never-resumed instances
    // (byte-identical to the v1 constant), hopCount-at-resume after a
    // redrive, so each sanctioned drive gets exactly one bounded window.
    const maxHopsTripped =
      willRoute &&
      exceedsMaxHops(instance.hopCount, instance.hopsBaseline ?? MAX_HOPS_BASELINE_V1, maxHops);
    const effectiveExit: WorkflowExitKind = maxHopsTripped ? "failed" : input.exit;
    const effectiveResultNote = maxHopsTripped
      ? `max_hops_exceeded: hop ${instance.hopCount + 1} would exceed loop_guards.max_hops=${maxHops}`
      : input.resultNote;
    // The route actually happens only when the guard did not trip.
    const routes = willRoute && !maxHopsTripped;
    let effectiveClosureEvidence = maxHopsTripped
      ? {
          ...(input.closureEvidence ?? {}),
          max_hops_guard: {
            code: "max_hops_exceeded",
            maxHops,
            hopCount: instance.hopCount,
            attemptedHop: instance.hopCount + 1,
          },
        }
      : input.closureEvidence;
    // OPR.0.4.6.WF2 FR-1 (arch PIN 1): the taken branch is recorded
    // ADDITIVELY in the trail row's structured evidence JSON (and in
    // last_continuation_decision below) — NEVER in closure_reason (a
    // closed Phase-A enum + kept hot-potato contract).
    if (routes && branchRouted && nextStep) {
      effectiveClosureEvidence = {
        ...(effectiveClosureEvidence ?? {}),
        branch_taken: { exit: input.exit, target: nextStep.id },
      };
    }

    const evaluatedAt = this.now().toISOString();

    // OPR.0.4.6.FAC1: the bound-rig resolution context — LAZY (building
    // it reads nothing; the snapshot materializes only if tier-3 role
    // resolution actually runs, which is strictly AFTER the frontier +
    // absorption guards above returned/threw for replays — guard B1's
    // zero-inventory-reads-on-replays pin holds by construction).
    // undefined for unbound instances (tier 3 does not exist for them).
    const roleCtx = roleResolutionContext(this.db, instance.boundRig, instance.boundPod);

    let nextQitemId: string | null = null;
    let nextOwnerSession: string | null = null;
    let nextStepId: string | null = null;
    // A same-role handoff that left the session closing its own packet for the role's preferred_targets (#3757).
    let sameRoleRerouteNotice: string | undefined;
    type PostCommitNudge = { destinationSession: string; nudge: boolean | undefined };
    let nextQitemCreatePostCommit: PostCommitNudge | null = null;
    // OPR.0.4.6.WF5 FR-2 class (a): the exception item's post-commit nudge
    // (delivery is best-effort; the durable item is the guarantee).
    let exceptionItemPostCommit: (PostCommitNudge & { qitemId: string }) | null = null;
    const persistedEvents: PersistedEvent[] = [];
    this.eventBus.withNotifyEnvelope((register) => {
      const registerEvent = (event: PersistedEvent): void => {
        persistedEvents.push(event);
        register(event);
      };
      // 1. Resolve next owner BEFORE closing prior so closure_target is set.
      // OPR.0.4.6.WF2: owner resolution runs for ANY route (structural
      // handoff or branch-mapped exit). A gated target step compiles to
      // the gate destination instead of the step's role owner (FR-5).
      let resolvedNextOwner: string | null = null;
      let gateCompile: GateCompileResult | null = null;
      // next_owner: same_as_previous, on a handoff into a step of the same role with no gate and no explicit owner: the
      // next packet stays with the session that closed this one, when that session was this packet's destination. The
      // step's value overrides the spec's.
      let continuation = false;
      const closerOwnedPacket = input.actorSession === currentPacket.destinationSession;
      if (routes) {
        if (!nextStep) {
          throw new WorkflowProjectorError(
            "no_next_step",
            `workflow instance ${instance.instanceId} reached terminal step "${currentStep.id}" but exit was handoff; use exit=done for terminal steps or extend the spec with a next step`,
            { instanceId: instance.instanceId, currentStepId: currentStep.id },
          );
        }
        if (nextStep.gate) {
          gateCompile = compileGate(spec, nextStep, (s) => this.nodeRuntimeOf(s), roleCtx);
          resolvedNextOwner = gateCompile.destinationSession;
        } else if (input.nextOwnerSession) {
          reconcileExplicitOwnerHarness(nextStep, input.nextOwnerSession, (s) =>
            this.nodeRuntimeOf(s),
          );
          resolvedNextOwner = input.nextOwnerSession;
        } else if (
          (nextStep.next_owner ?? spec.next_owner) === "same_as_previous" &&
          input.exit === "handoff" &&
          nextStep.actor_role === currentStep.actor_role &&
          closerOwnedPacket
        ) {
          reconcileExplicitOwnerHarness(nextStep, input.actorSession, (s) => this.nodeRuntimeOf(s), "continuation");
          resolvedNextOwner = input.actorSession;
          continuation = true;
        } else {
          let owner: string | null;
          try {
            owner = resolveDefaultOwner(spec, nextStep, (s) => this.nodeRuntimeOf(s), roleCtx);
          } catch (err) {
            // The bound-rig resolver names its own repairs and is shared with gates, where --next-owner does not
            // apply; on this path an explicit owner is one more way out, so name it here.
            if (err instanceof WorkflowProjectorError && err.code === "next_owner_unresolved") {
              throw new WorkflowProjectorError(
                err.code,
                `${err.message} Or supply nextOwnerSession explicitly (rig workflow project --next-owner <session>).`,
                err.details,
              );
            }
            throw err;
          }
          if (!owner) {
            throw new WorkflowProjectorError(
              "next_owner_unresolved",
              `cannot resolve next owner for step "${nextStep.id}" (role "${nextStep.actor_role}"); supply nextOwnerSession explicitly (rig workflow project --next-owner <session>) or add preferred_targets to the role in the spec`,
              { instanceId: instance.instanceId, nextStepId: nextStep.id, nextRole: nextStep.actor_role },
            );
          }
          resolvedNextOwner = owner;
          if (
            input.exit === "handoff" &&
            nextStep.actor_role === currentStep.actor_role &&
            (spec.roles?.[nextStep.actor_role]?.preferred_targets ?? []).length > 0 &&
            closerOwnedPacket &&
            owner !== input.actorSession
          ) {
            sameRoleRerouteNotice =
              `next owner ${owner} for step "${nextStep.id}" comes from preferred_targets of role "${nextStep.actor_role}", ` +
              `not from ${input.actorSession}, which closed its own packet in the same role; ` +
              `pass --next-owner ${input.actorSession} to keep it, or set next_owner: same_as_previous in the spec`;
          }
        }
      }

      if (resolvedNextOwner) assertBoundWorkflowTarget(resolvedNextOwner, this.queueRepo);

      // 2. R1 fix (guard blocker 1): close the current packet via Phase A's
      // QueueRepository.updateWithinTransaction. This validates closure
      // (Phase A hot-potato strict-rejection invariants), persists closure
      // metadata (closure_reason, closure_target, handed_off_to / blocked_on),
      // appends queue_transitions, and emits queue.updated — all inside this
      // outer transaction. The Phase A closure authority is preserved.
      if (!alreadyClosed) {
        const closure = workflowExitToQueueClosure(
          { ...input, exit: effectiveExit, resultNote: effectiveResultNote },
          resolvedNextOwner,
        );
        const queueUpdate = this.queueRepo.updateWithinTransaction({
          qitemId: input.currentPacketId,
          actorSession: input.actorSession,
          identityProvenance: input.identityProvenance ?? null,
          writerRuntime: input.writerRuntime,
          viaWorkflowVerb: true,
          state: closure.state,
          closureReason: closure.closureReason,
          closureTarget: closure.closureTarget ?? undefined,
          handedOffTo: closure.handedOffTo,
          blockedOn: closure.blockedOn,
          transitionNote: [closure.transitionNote, unansweredHumanGate].filter(Boolean).join("; "),
          wakeMaxSeconds: effectiveExit === "waiting" && !routes ? currentStep.re_present_max_seconds : undefined,
          wakeProgressEvidence: input.closureEvidence,
          wakeAfterSeconds:
            effectiveExit === "waiting" && !routes
              ? currentStep.re_present_after_seconds
              : undefined,
          wakeMessage:
            effectiveExit === "waiting" && !routes && currentStep.re_present_after_seconds !== undefined
              ? workflowWaitWakeMessage({
                  spec,
                  instance,
                  step: currentStep,
                  packetId: input.currentPacketId,
                  ownerSession: currentPacket.destinationSession,
                })
              : undefined,
        });
        registerEvent(queueUpdate.persistedEvent);
      }

      // 3. If this close routes (structural handoff OR branch-mapped
      // exit): create the next-step qitem in the same txn. A gated
      // target compiles to the gate item (FR-5) — the SHIPPED write
      // path (tier/summary/evidence_ref) — instead of an ordinary
      // step packet; the instance then PARKS (status ladder below).
      let createdNext: { qitemId: string; persistedEvent: PersistedEvent; destinationSession: string; nudge: boolean | undefined } | null = null;
      if (routes && nextStep && resolvedNextOwner) {
        nextOwnerSession = resolvedNextOwner;
        nextStepId = nextStep.id;
        // OPR.0.4.6.FAC1 (arch-endorsed): the ADDITIVE owner_resolution
        // trail evidence — which tier resolved this routing decision
        // (the branch_taken precedent; structured evidence JSON, NEVER
        // closure_reason). Makes the determinism proofs readable and
        // gives trace a rendering cell.
        effectiveClosureEvidence = {
          ...(effectiveClosureEvidence ?? {}),
          owner_resolution: {
            mode: gateCompile
              ? "gate"
              : input.nextOwnerSession
                ? "explicit"
                : continuation
                  ? "continuation"
                  : (spec.roles?.[nextStep.actor_role]?.preferred_targets ?? []).length > 0
                  ? "preferred_targets"
                  : "role",
            role: nextStep.actor_role,
            ...(instance.boundRig ? { boundRig: instance.boundRig } : {}),
            seat: resolvedNextOwner,
          },
        };
        // OPR.0.4.6.WF5 FR-1 class (c) (guard code-review fold): a HUMAN
        // gate reach IS the exception, and the WF-2 compiled item IS the
        // attention item (no second item ever) — so the class-(c)
        // exception identity rides THIS packet's tags. The packet id is
        // PREALLOCATED so occurrence:<gatePacketId> exists at create
        // (identity queryable from birth — arch cell-2). Handler-role
        // gates stay negative (deterministic handoffs, not exceptions).
        const nextPacketId = newQitemId();
        const gateException =
          gateCompile
            ? classifyGateTrip({
                workflowName: instance.workflowName,
                instanceId: instance.instanceId,
                gatedStepId: nextStep.id,
                gateKind: gateCompile.kind,
                gatePacketId: nextPacketId,
                parkOn: gateCompile.parkOn,
              })
            : null;
        // P34 (site :466, the ROUTES branch) — the stage call follows the create
        // immediately below; see the seam assert at the end of this transaction.
        createdNext = this.queueRepo.createWithinTransaction({
          qitemId: nextPacketId,
          sourceSession: input.actorSession,
          identityProvenance: input.identityProvenance ?? null,
          writerRuntime: input.writerRuntime,
          destinationSession: resolvedNextOwner,
          body: workflowHandoffBody({
            library: this.guidanceLibrary,
            spec,
            instance,
            currentStep,
            nextStep,
            actorSession: input.actorSession,
            resultNote: effectiveResultNote,
            gate: gateCompile,
            packetId: nextPacketId,
            ownerSession: resolvedNextOwner,
          }),
          priority: "routine",
          tier: gateCompile?.tier ?? "mode2",
          tags: [
            "workflow",
            gateCompile ? "gate" : "handoff",
            `workflow:${spec.id}`,
            `instance:${instance.instanceId}`,
            ...(gateException ? workflowExceptionTags(gateException.identity).filter((t) => !t.startsWith("workflow:") && !t.startsWith("instance:")) : []),
            ...packetScopeTags(instance, nextStep.id),
          ],
          summary: gateCompile ? gateCompile.summary ?? undefined : workflowRunSummary(instance.runTitle, nextStep),
          evidenceRef: gateCompile?.evidenceRef ?? undefined,
          chainOfRecord: [input.currentPacketId],
        });
        nextQitemId = createdNext.qitemId;
        nextQitemCreatePostCommit = {
          destinationSession: createdNext.destinationSession,
          nudge: createdNext.nudge,
        };
        // P34: stage the next-step packet's wake intent in THIS transaction, so
        // the close and the durable wake are one act or none.
        this.queueRepo.stageHandoffWake(
          createdNext.qitemId,
          input.actorSession,
          createdNext.destinationSession,
          input.identityProvenance ?? null,
          createdNext.nudge,
        );
        // OPR.0.4.6.WF2 FR-5 (guard blocker 1): a HUMAN gate packet PARKS
        // in the same txn — state=blocked, blocked_on=<human seat> — the
        // exact leg-1 shape the shipped `rig queue resolve` verb acts on
        // (validateHumanPark enforces summary + evidence_ref here, carried
        // from create). Resolve unparks it for the step owner to resume.
        if (gateCompile?.parkOn) {
          const parked = this.queueRepo.updateWithinTransaction({
            qitemId: createdNext.qitemId,
            actorSession: input.actorSession,
            identityProvenance: input.identityProvenance ?? null,
            writerRuntime: input.writerRuntime,
            state: "blocked",
            closureReason: "blocked_on",
            closureTarget: gateCompile.parkOn,
            blockedOn: gateCompile.parkOn,
            transitionNote: `workflow gate: parked on ${gateCompile.parkOn} pending sign-off`,
          });
          registerEvent(parked.persistedEvent);
        }
      }

      // OPR.0.4.6.WF1 FR-1 proof seam (ACK Rev-2, reviewer-approved
      // shape): an env-gated hold INSIDE the transaction, between the
      // queue close / next-qitem create and the trail append, giving
      // the fr1-midtxn-process-kill VM proof a deterministic window to
      // SIGKILL the daemon mid-transaction. Default off/absent = zero
      // effect (test-only; never set in production). Synchronous by
      // design — better-sqlite3 transactions are sync.
      const holdMs = Number(process.env.OPENRIG_TEST_WF_TXN_HOLD_MS ?? 0);
      if (holdMs > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs);
      }

      // 4. Append step trail entry (prior + next ids).
      if (alreadyClosed) {
        effectiveClosureEvidence = { ...(effectiveClosureEvidence ?? {}), [QUEUE_ROW_ALREADY_CLOSED]:
          alreadyClosedRecord(input, alreadyClosed, nextQitemId ? [nextQitemId] : [], nextStepId ? [nextStepId] : [],
            nextQitemId && nextOwnerSession ? [nextOwnerSession] : []) };
      }
      this.trailLog.record({
        instanceId: instance.instanceId,
        stepId: currentStep.id,
        stepRole: currentStep.actor_role,
        closedAt: evaluatedAt,
        closureReason: effectiveExit,
        closureEvidence: effectiveClosureEvidence ?? null,
        actorSession: input.actorSession,
        nextQitemId,
        priorQitemId: input.currentPacketId,
      });

      // 5. Update instance frontier + status.
      // R1 fix (guard blocker 2b): on exit=waiting, PRESERVE the closed
      // packet on the frontier. workflow-keepalive treats waiting as
      // eligible and resolves owners from current_frontier_json; removing
      // the packet would leave a single-packet waiting workflow with no
      // owner to wake.
      const remainingFrontier = instance.currentFrontier.filter(
        (id) => id !== input.currentPacketId,
      );
      let nextFrontier: string[];
      if (nextQitemId) {
        // OPR.0.4.6.WF2: a ROUTED close (structural handoff OR a
        // branch-mapped exit — including a mapped `waiting`) moves the
        // frontier to the new packet. Checked FIRST so a mapped waiting
        // routes instead of re-parking the closed packet.
        nextFrontier = [...remainingFrontier, nextQitemId];
      } else if (effectiveExit === "waiting") {
        // Unrouted waiting: keep the closed packet on frontier; the
        // watchdog uses it to wake the owner.
        nextFrontier = [...remainingFrontier, input.currentPacketId];
      } else {
        nextFrontier = remainingFrontier;
      }
      // R1 fix (guard blocker 2a): exit=failed sets status=failed, NOT
      // completed. Emits workflow.failed instead of workflow.completed.
      // OPR.0.4.6.WF2: a ROUTED close keeps the instance ACTIVE bound to
      // the route target (the branch execution contract) — UNLESS the
      // target step is GATED, in which case the instance parks honestly
      // (`waiting`) on the gate item until resolve/close continues it.
      // Non-routed exits keep today's ladder byte-identically.
      let nextStatus: WorkflowInstance["status"];
      let completedAt: string | null = null;
      if (routes) {
        nextStatus = gateCompile ? "waiting" : "active";
      } else if (effectiveExit === "waiting") {
        nextStatus = "waiting";
      } else if (effectiveExit === "failed") {
        nextStatus = "failed";
        completedAt = evaluatedAt;
      } else if (nextFrontier.length === 0) {
        nextStatus = "completed";
        completedAt = evaluatedAt;
      } else {
        nextStatus = "active";
      }
      // R2 fix: set durable current_step_id transition.
      //   routed (handoff or branch) → route target step
      //   waiting (unrouted)         → preserve (resume on same packet/step)
      //   done / failed (unrouted)   → clear (terminal)
      let currentStepIdUpdate: "preserve" | "clear" | string;
      if (routes && nextStep) {
        currentStepIdUpdate = nextStep.id;
      } else if (effectiveExit === "waiting") {
        currentStepIdUpdate = "preserve";
      } else {
        // done or failed
        currentStepIdUpdate = "clear";
      }
      this.instanceStore.updateFrontier(instance.instanceId, nextFrontier, nextStatus, {
        // A branch route IS an advance (arch PIN 2): it bumps the hop
        // count and the FR-5 version guard under the identical
        // discipline as the linear path.
        bumpHopCount: routes,
        lastContinuationDecision: {
          exit: effectiveExit,
          actorSession: input.actorSession,
          closedPacket: input.currentPacketId,
          nextPacket: nextQitemId,
          resultNote: effectiveResultNote ?? null,
          blockedOn: input.blockedOn ?? null,
          currentStep: currentStep.id,
          // OPR.0.4.6.WF2 FR-1 (arch PIN 1): ADDITIVE branch-taken
          // record — null on every non-branch close.
          branchTaken: routes && branchRouted && nextStep ? nextStep.id : null,
        },
        completedAt,
        currentStepId: currentStepIdUpdate,
        // FR-5: the optimistic-concurrency guard — this write commits
        // only if no other writer advanced the instance since our read;
        // a stale writer throws instance_version_conflict and the whole
        // scribe transaction rolls back.
        expectedVersion: instance.version,
      });

      // 5b. OPR.0.4.6.WF1 FR-3: keepalive arm/disarm INSIDE the scribe
      // txn. A handoff ensures the per-instance job is armed (idempotent
      // — also heals pre-WF-1 instances on their first post-upgrade
      // hop); a terminal status disarms it (no orphaned watchdog
      // noise). Waiting keeps the deadline-gated job armed but quiet while
      // blocked; an authored re-presentation rule uses the separate one-shot
      // park timer above. Plain INSERT/UPDATE, verified txn-composable.
      if (this.watchdogJobsRepo) {
        if (routes && resolvedNextOwner) {
          // Any route arms the keepalive for the new owner — including a gate
          // park, whose delivery attention is handled by the queue wake intent.
          ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
            instanceId: instance.instanceId,
            targetSession: resolvedNextOwner,
            registeredBySession: input.actorSession,
          });
        } else if (nextStatus === "completed" || nextStatus === "failed") {
          disarmWorkflowKeepalive(
            this.watchdogJobsRepo,
            instance.instanceId,
            `workflow_${nextStatus}`,
          );
        }
      }

      // 6. Persist workflow events within the same txn.
      registerEvent(
        this.eventBus.persistWithinTransaction({
          type: "workflow.step_closed",
          instanceId: instance.instanceId,
          stepId: currentStep.id,
          closureReason: effectiveExit,
          actorSession: input.actorSession,
          priorQitemId: input.currentPacketId,
        }),
      );
      if (createdNext && nextStep && resolvedNextOwner) {
        registerEvent(createdNext.persistedEvent);
        registerEvent(
          this.eventBus.persistWithinTransaction({
            type: "workflow.next_qitem_projected",
            instanceId: instance.instanceId,
            nextQitemId: createdNext.qitemId,
            nextOwner: createdNext.destinationSession,
            nextStepId: nextStep.id,
          }),
        );
      }
      if (nextStatus === "completed") {
        registerEvent(
          this.eventBus.persistWithinTransaction({
            type: "workflow.completed",
            instanceId: instance.instanceId,
            workflowName: instance.workflowName,
          }),
        );
      } else if (nextStatus === "failed") {
        registerEvent(
          this.eventBus.persistWithinTransaction({
            type: "workflow.failed",
            instanceId: instance.instanceId,
            workflowName: instance.workflowName,
            reason: effectiveResultNote ?? "workflow_step_failed",
          }),
        );
        exceptionItemPostCommit = this.admitFailureException(
          input, instance, spec, currentStep, effectiveResultNote ?? null, registerEvent,
        );
      }

      // P34: the W1 seam, LAST statement of this transaction. The two successor
      // branches are MUTUALLY EXCLUSIVE — nextStatus==="failed" requires
      // routes===false (see the status ladder above), so :466 and :729 are
      // alternatives within one execution, never two successors. Each branch is
      // therefore asserted on its own. A park (`waiting`) or a no-successor
      // closure reaches neither arm: the primitive itself returns early on a
      // non-terminal source, and a closure with no successor has no wake to make
      // durable.
      const excStaged = exceptionItemPostCommit as (PostCommitNudge & { qitemId: string }) | null;
      if (createdNext) {
        this.queueRepo.assertTerminalClosureHasIntent(
          input.currentPacketId,
          createdNext.qitemId,
          createdNext.nudge,
        );
      } else if (excStaged) {
        this.queueRepo.assertTerminalClosureHasIntent(
          input.currentPacketId,
          excStaged.qitemId,
          excStaged.nudge,
        );
      }
    });

    // OPR.0.4.6.WF5 FR-2: best-effort nudge for the exception item (the
    // shipped non-fatal delivery pattern — the durable item is the
    // guarantee, the nudge is a courtesy).
    // P34: both deliveries go through the SHARED staged-intent path, which claims
    // and finalizes the row staged in the transaction above. maybeNudge would send
    // without finalizing, leaving the intent `pending` for the startup recovery
    // sweep to deliver a SECOND time. With no intent store attached the shared
    // path falls back to the same best-effort nudge as before.
    const excPost = exceptionItemPostCommit as (PostCommitNudge & { qitemId: string }) | null;
    if (excPost) {
      await this.queueRepo.deliverWakeForSuccessor(
        excPost.qitemId,
        excPost.destinationSession,
        excPost.nudge,
        input.actorSession,
      );
    }
    const postCommit = nextQitemCreatePostCommit as PostCommitNudge | null;
    if (nextQitemId && postCommit) {
      await this.queueRepo.deliverWakeForSuccessor(
        nextQitemId,
        postCommit.destinationSession,
        postCommit.nudge,
        input.actorSession,
      );
    }

    const updatedInstance = this.instanceStore.getByIdOrThrow(instance.instanceId);
    return {
      instance: updatedInstance,
      closurePriorPacketId: input.currentPacketId,
      closureReason: effectiveExit,
      nextQitemId,
      nextOwnerSession,
      nextStepId,
      emittedEventTypes: persistedEvents.map((e) => e.type),
      ...(proofSubject ? { proofSubject } : {}),
      ...withAdvisories([
        unansweredHumanGate,
        alreadyClosed ? alreadyClosedNotice(input.currentPacketId, alreadyClosed, input.exit) : undefined,
        sameRoleRerouteNotice,
      ]),
    };
  }

  /** A repeat, with the same whole intent, of the latest projection recorded on a packet the queue had already closed
   *  (and still has): the same result, read from that projection's trail record, with nothing written. Otherwise null. */
  private alreadyClosedReplay(instance: WorkflowInstance, input: ProjectStepInput): ProjectStepResult | null {
    const packet = this.queueRepo.getById(input.currentPacketId);
    if (!packet || !isTerminalState(packet.state)) return null;
    const entry = this.trailLog.listForInstanceInAppendOrder(instance.instanceId)
      .filter((candidate) => candidate.priorQitemId === input.currentPacketId && candidate.closureReason !== "resumed").at(-1);
    const recorded = readAlreadyClosedRecord(entry?.closureEvidence);
    if (!entry || !recorded || !sameIntent(recorded, input)) return null;
    const nextQitemId = recorded.next_qitem_ids[0] ?? null;
    const specRow = this.specCache.getForInstance(instance);
    const step = specRow?.spec.steps.find(candidate => candidate.id === entry.stepId);
    const proofSubject = step && specRow ? readWorkflowProofSubject(step, instance, specRow.sourcePath) : undefined;
    return {
      instance,
      closurePriorPacketId: input.currentPacketId,
      closureReason: entry.closureReason as WorkflowExitKind,
      nextQitemId,
      // The owner recorded at projection, not the row's current one; an older record without it reads the row.
      nextOwnerSession: recorded.next_owners ? recorded.next_owners[0] ?? null
        : nextQitemId ? this.queueRepo.getById(nextQitemId)?.destinationSession ?? null : null,
      nextStepId: recorded.next_step_ids[0] ?? null,
      nextQitemIds: recorded.next_qitem_ids,
      nextStepIds: recorded.next_step_ids,
      emittedEventTypes: [],
      absorbedReplay: true,
      ...(proofSubject ? { proofSubject } : {}),
      advisories: [alreadyClosedNotice(input.currentPacketId, recorded.state, input.exit)],
    };
  }

  /** Failure, owning task and wake commit together on both executor paths.
   * Caller invokes only for an unhandled failure, never mapped remediation. */
  private admitFailureException(
    input: ProjectStepInput,
    instance: WorkflowInstance,
    spec: WorkflowSpec,
    currentStep: WorkflowStepSpec,
    failureReason: string | null,
    registerEvent: (event: PersistedEvent) => void,
    occurrenceId?: string,
  ): { qitemId: string; destinationSession: string; nudge: boolean | undefined } {
    const exception = classifyFailureOccurrence({
      instance, failedStepId: currentStep.id, failedPacketId: input.currentPacketId, failureReason,
    });
    const route = resolveExceptionRoute({
      exceptionClass: exception.identity.exceptionClass,
      spec,
      hostDialDefault: this.exceptionDial?.hostDefault() ?? null,
      // FAC-1 (arch Q3 — routing uniformity, bounded): declared
      // preferred_targets stay the override; a bound instance's
      // orchestrator-role dial position falls through to a
      // capability pick on the bound rig (evidenced no-match →
      // registered-human selection, with an explicit error if no
      // human can be selected). Evidence-read failures propagate
      // and roll back the close. Fresh decision per episode.
      resolveRoleTarget: (role) =>
        spec.roles?.[role]?.preferred_targets?.[0] ??
        tryResolveRoleByCapability(roleResolutionContext(this.db, instance.boundRig, instance.boundPod), role),
      humanFallbackSeat: this.exceptionDial?.humanFallbackSeat,
    });
    const evidenceRef = `rig workflow trace ${instance.instanceId}`;
    const itemBody =
      `WORKFLOW EXCEPTION (${exception.identity.exceptionClass})\n` +
      `workflow: ${instance.workflowName} v${instance.workflowVersion}\n` +
      `instance: ${instance.instanceId}\n` +
      `step: ${currentStep.id} (role ${currentStep.actor_role})\n` +
      `occurrence: ${input.currentPacketId}\n` +
      `reason: ${exception.reason}\n` +
      `evidence: ${evidenceRef}\n` +
      `resolve: diagnose via the trace above, then \`rig workflow resume ${instance.instanceId}${occurrenceId ? ` --occurrence ${occurrenceId}` : ""} [--decision <text>]\` re-drives from this step (completed steps never re-run).`;
    // Routed to the person, a failed workflow step is an approval whose wait costs now: alert them.
    const createExceptionItem = (destination: string, tier: string, toPerson: boolean) => {
      assertBoundWorkflowTarget(destination, this.queueRepo);
      return this.queueRepo.createWithinTransaction({
        sourceSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null,
        writerRuntime: input.writerRuntime,
        destinationSession: destination,
        body: itemBody,
        priority: "urgent",
        tier,
        tags: [...workflowExceptionTags(exception.identity), ...packetScopeTags(instance, currentStep.id)],
        summary: exception.reason,
        evidenceRef,
        chainOfRecord: [input.currentPacketId],
        ...(toPerson ? { humanAlert: true } : {}),
      });
    };
    let createdException;
    if (!route.humanRouted && !this.queueRepo.acceptsDestination(route.destinationSession)) {
      createdException = createExceptionItem(workflowHumanDestination(this.exceptionDial?.humanFallbackSeat), "human-gate", true);
    } else {
      try {
        createdException = createExceptionItem(route.destinationSession, route.tier, route.humanRouted === true);
      } catch (error) {
        if (!(error instanceof QueueRepositoryError) || error.code !== "unknown_destination_rig" || route.humanRouted) throw error;
        // Only an unavailable agent rig invokes human selection. Other
        // admission/storage failures propagate unchanged and roll back the
        // close, retaining the failure+attention-item atomic contract.
        createdException = createExceptionItem(
          workflowHumanDestination(this.exceptionDial?.humanFallbackSeat),
          "human-gate",
          true,
        );
      }
    }
    registerEvent(createdException.persistedEvent);
    this.queueRepo.stageHandoffWake(createdException.qitemId, input.actorSession,
      createdException.destinationSession, input.identityProvenance ?? null, createdException.nudge);
    return { qitemId: createdException.qitemId, destinationSession: createdException.destinationSession, nudge: createdException.nudge };
  }

  /** Owner and gate for each step about to be projected, resolved before anything is written. A gated step's owner is
   *  its gate's destination, so an explicit owner applies only to the successors without a gate: with none, every gate
   *  keeps its owner; with one, that step takes it; with more, the choice is ambiguous and nothing is written. */
  private planSuccessors(instance: WorkflowInstance, spec: WorkflowSpec, steps: WorkflowStepSpec[], nextOwnerSession?: string): SuccessorPlan[] {
    const eligible = steps.filter((step) => !step.gate);
    if (nextOwnerSession && eligible.length > 1) {
      throw new WorkflowProjectorError("next_owner_ambiguous",
        `nextOwnerSession can't choose among the dependency successors it would apply to (${eligible.map((step) => step.id).join(", ")}); omit --next-owner to use each step's configured owner`,
        { instanceId: instance.instanceId, stepIds: eligible.map((step) => step.id), nextOwnerSession });
    }
    return steps.map((step) => {
      const gate = step.gate
        ? compileGate(spec, step, (session) => this.nodeRuntimeOf(session), roleResolutionContext(this.db, instance.boundRig, instance.boundPod))
        : null;
      let owner: string | null;
      if (gate) {
        owner = gate.destinationSession;
      } else if (nextOwnerSession) {
        reconcileExplicitOwnerHarness(step, nextOwnerSession, (session) => this.nodeRuntimeOf(session));
        owner = nextOwnerSession;
      } else {
        owner = resolveDefaultOwner(spec, step, (session) => this.nodeRuntimeOf(session), roleResolutionContext(this.db, instance.boundRig, instance.boundPod));
      }
      if (!owner) {
        throw new WorkflowProjectorError("next_owner_unresolved", `cannot resolve next owner for dependency step "${step.id}"`, { instanceId: instance.instanceId, stepId: step.id });
      }
      assertBoundWorkflowTarget(owner, this.queueRepo);
      return { step, gate, owner, packetId: newQitemId() };
    });
  }

  /** One packet per planned step, inside the caller's envelope: the queue row and its staged wake, a gate's park, the
   *  frontier binding, the keepalive and the projected event. The caller updates the frontier and status, and delivers
   *  the wakes after commit. Ordinary projection and a revision share it. */
  private createSuccessors(input: {
    instance: WorkflowInstance;
    spec: WorkflowSpec;
    plans: SuccessorPlan[];
    actorSession: string;
    identityProvenance: string | null;
    writerRuntime?: string;
    chainOfRecord: string[];
    body: (plan: SuccessorPlan) => string;
    binding: { branchDrive: number; hopCount: number; hopsBaseline: number };
    addEvent: (event: PersistedEvent) => void;
  }): ProjectedSuccessor[] {
    const { instance, spec, actorSession, identityProvenance, addEvent } = input;
    return input.plans.map((plan) => {
      const created = this.queueRepo.createWithinTransaction({
        qitemId: plan.packetId,
        sourceSession: actorSession,
        identityProvenance,
        writerRuntime: input.writerRuntime,
        destinationSession: plan.owner,
        body: input.body(plan),
        priority: "routine",
        tier: plan.gate?.tier ?? "mode2",
        tags: ["workflow", plan.gate ? "gate" : "handoff", `workflow:${spec.id}`, `instance:${instance.instanceId}`, `step:${plan.step.id}`, ...packetScopeTags(instance, plan.step.id)],
        summary: plan.gate ? plan.gate.summary ?? undefined : workflowRunSummary(instance.runTitle, plan.step),
        evidenceRef: plan.gate?.evidenceRef ?? undefined,
        chainOfRecord: input.chainOfRecord,
      });
      addEvent(created.persistedEvent);
      this.queueRepo.stageHandoffWake(created.qitemId, actorSession, created.destinationSession, identityProvenance, created.nudge);
      if (plan.gate?.parkOn) {
        const parked = this.queueRepo.updateWithinTransaction({
          qitemId: created.qitemId,
          actorSession,
          identityProvenance,
          writerRuntime: input.writerRuntime,
          state: "blocked",
          closureReason: "blocked_on",
          closureTarget: plan.gate.parkOn,
          blockedOn: plan.gate.parkOn,
          transitionNote: `workflow gate: parked on ${plan.gate.parkOn} pending sign-off`,
        });
        addEvent(parked.persistedEvent);
      }
      this.instanceStore.bindFrontierPacket({
        instanceId: instance.instanceId,
        packetId: created.qitemId,
        stepId: plan.step.id,
        ...input.binding,
      });
      if (this.watchdogJobsRepo) {
        ensureWorkflowKeepaliveArmed(this.watchdogJobsRepo, {
          instanceId: instance.instanceId,
          packetId: created.qitemId,
          targetSession: plan.owner,
          registeredBySession: actorSession,
        });
      }
      addEvent(this.eventBus.persistWithinTransaction({ type: "workflow.next_qitem_projected", instanceId: instance.instanceId, nextQitemId: created.qitemId, nextOwner: plan.owner, nextStepId: plan.step.id }));
      return { qitemId: created.qitemId, step: plan.step, owner: plan.owner, nudge: created.nudge, blocked: Boolean(plan.gate?.parkOn) };
    });
  }

  /** A revision's newly ready steps: owners and gates from the revised specification (already in the spec cache under
   *  `workflowVersion`), resolved before the revision writes, so an unresolved owner refuses the whole revision. */
  planRevisionSuccessors(instance: WorkflowInstance, workflowVersion: string, stepIds: string[]): { spec: WorkflowSpec; plans: SuccessorPlan[] } {
    const spec = this.specCache.getForInstance({ workflowName: instance.workflowName, workflowVersion, boundRig: instance.boundRig, startedSpec: null })?.spec;
    if (!spec) {
      throw new WorkflowProjectorError("spec_not_cached", `revised workflow spec ${instance.workflowName}@${workflowVersion} is not in the spec cache`, { instanceId: instance.instanceId, workflowVersion });
    }
    const steps = stepIds.map((id) => spec.steps.find((step) => step.id === id));
    if (steps.some((step) => !step)) {
      throw new WorkflowProjectorError("branch_target_missing", "a step the revision projects is missing from the revised specification", { instanceId: instance.instanceId, stepIds });
    }
    return { spec, plans: this.planSuccessors(instance, spec, steps as WorkflowStepSpec[]) };
  }

  /** Projects a revision's planned steps through ordinary projection's path, inside the revision's envelope, then
   *  updates the frontier and status under the instance's version. The revision is their provenance: no packet closed,
   *  so they start a fresh branch with no chain of record. The caller delivers the wakes after commit. */
  projectRevisionSuccessors(input: {
    instance: WorkflowInstance;
    spec: WorkflowSpec;
    plans: SuccessorPlan[];
    actorSession: string;
    operationKey: string;
    reason: string;
    register: (event: PersistedEvent) => void;
  }): ProjectedSuccessor[] {
    const { instance, spec, actorSession } = input;
    const created = this.createSuccessors({
      instance, spec, plans: input.plans, actorSession, identityProvenance: null, chainOfRecord: [], addEvent: input.register,
      body: (plan) => workflowHandoffBody({
        library: this.guidanceLibrary,
        spec,
        instance,
        currentStep: null,
        revision: { operationKey: input.operationKey, reason: input.reason },
        nextStep: plan.step,
        actorSession,
        resultNote: undefined,
        gate: plan.gate,
        packetId: plan.packetId,
        ownerSession: plan.owner,
      }),
      binding: { branchDrive: 0, hopCount: 0, hopsBaseline: 0 },
    });
    const nextFrontier = [...instance.currentFrontier, ...created.map((packet) => packet.qitemId)];
    const nextStatus: WorkflowInstance["status"] = nextFrontier.every((packetId) => this.queueRepo.getById(packetId)?.state === "blocked")
      ? "waiting" : "active";
    const nextBindings = this.instanceStore.listFrontierBindings(instance.instanceId);
    this.instanceStore.updateFrontier(instance.instanceId, nextFrontier, nextStatus, {
      bumpHopCount: created.length > 0,
      currentStepId: nextBindings.length === 1 ? nextBindings[0]!.stepId : "clear",
      expectedVersion: instance.version,
    });
    return created;
  }

  private async projectDependencyGraph(args: {
    input: ProjectStepInput;
    instance: WorkflowInstance;
    spec: WorkflowSpec;
    currentStep: WorkflowStepSpec;
    packetBinding: import("./workflow-types.js").WorkflowFrontierBinding;
    currentOwnerSession: string;
    unansweredHumanGate?: string;
    /** The queue state of a frontier packet that was already closed; its row isn't written. */
    alreadyClosed: string | null;
  }): Promise<ProjectStepResult> {
    const { input, instance, spec, currentStep, packetBinding, currentOwnerSession, unansweredHumanGate, alreadyClosed } = args;
    if (input.exit === "waiting" && instance.status === "waiting" && matchesStoredWaitingDecision(instance, input, currentStep.id, this.trailLog)) {
      return {
        instance,
        closurePriorPacketId: input.currentPacketId,
        closureReason: "waiting",
        nextQitemId: null,
        nextOwnerSession: null,
        nextStepId: null,
        nextQitemIds: [],
        nextStepIds: [],
        emittedEventTypes: [],
        absorbedReplay: true,
      };
    }

    const mappedTarget = currentStep.next_hop?.on?.[input.exit];
    const completesPrerequisite = input.exit === "done" || input.exit === "handoff";
    const trail = this.trailLog.listForInstanceInAppendOrder(instance.instanceId);
    const completed = completedStepIds(spec, trail, completesPrerequisite ? currentStep.id : undefined);

    const liveBindings = this.instanceStore.listFrontierBindings(instance.instanceId);
    const unresolved = this.instanceStore.listFailureOccurrences(instance.instanceId, "unresolved");
    const unresolvedStepIds = new Set(unresolved.map((occurrence) => occurrence.stepId));
    let nextSteps: WorkflowStepSpec[] = [];
    // Stale prerequisites started again for a successor; they go to their own owners, not the caller's override.
    const rerunStepIds = new Set<string>();
    if (mappedTarget) {
      const target = spec.steps.find((step) => step.id === mappedTarget);
      if (!target) {
        throw new WorkflowProjectorError("branch_target_missing", `step "${currentStep.id}" maps ${input.exit} to missing step "${mappedTarget}"`, { instanceId: instance.instanceId, stepId: currentStep.id, mappedTarget });
      }
      // A done or handoff route into a step that another packet holds already adds no second packet: that one runs it.
      const targetLive = completesPrerequisite && liveBindings
        .some((binding) => binding.stepId === target.id && binding.packetId !== input.currentPacketId);
      nextSteps = targetLive ? [] : [target];
    } else if (completesPrerequisite) {
      // The packet being closed doesn't hold its step: a closing step whose completion doesn't count is walked through.
      const heldStepIds = new Set(liveBindings
        .filter((binding) => binding.packetId !== input.currentPacketId).map((binding) => binding.stepId));
      const open = (step: WorkflowStepSpec) =>
        !completed.has(step.id) && !heldStepIds.has(step.id) && !unresolvedStepIds.has(step.id);
      const successors = spec.steps.filter((candidate) => (candidate.depends_on ?? []).includes(currentStep.id) && open(candidate));
      const ready = (step: WorkflowStepSpec) => (step.depends_on ?? []).every((dependency) => completed.has(dependency));
      // A successor held up by a prerequisite that completed before an earlier step ran again gets that work run again,
      // from the earliest stale step whose own prerequisites count, unless it is live already. Nothing else would start
      // it, and the run would end with the successor never run.
      const ranBefore = new Set([currentStep.id, ...trail
        .filter((entry) => entry.closureReason === "done" || entry.closureReason === "handoff").map((entry) => entry.stepId)]);
      const rerun = new Set<string>();
      // The walk from a successor keeps to steps that ran before. The walk at completion also enters a prerequisite that
      // never ran, but only below a stale step that needs it.
      const findStale = (stepId: string, visited: Set<string>, enterNeverRun: boolean): void => {
        const step = spec.steps.find((candidate) => candidate.id === stepId);
        if (visited.has(stepId) || !step || !(enterNeverRun || ranBefore.has(stepId)) || !open(step)) return;
        visited.add(stepId);
        const pending = (step.depends_on ?? []).filter((dependency) => !completed.has(dependency));
        if (pending.length === 0) rerun.add(stepId);
        else pending.forEach((dependency) => findStale(dependency, visited, enterNeverRun));
      };
      const visitedFromSuccessors = new Set<string>();
      successors.filter((candidate) => !ready(candidate))
        .forEach((candidate) => (candidate.depends_on ?? [])
          .forEach((dependency) => findStale(dependency, visitedFromSuccessors, false)));
      const direct = successors.filter(ready);
      nextSteps = spec.steps.filter((step) => direct.includes(step) || rerun.has(step.id));
      // The run would complete here: no step is queued, no other packet is live and no failure is unresolved. A step that
      // ran before and no longer counts runs again, and so does a prerequisite of it that never ran.
      if (nextSteps.length === 0 && unresolved.length === 0
        && instance.currentFrontier.every((packetId) => packetId === input.currentPacketId)) {
        const visitedAtCompletion = new Set<string>();
        spec.steps.filter((step) => ranBefore.has(step.id))
          .forEach((step) => findStale(step.id, visitedAtCompletion, true));
        nextSteps = spec.steps.filter((step) => rerun.has(step.id));
      }
      nextSteps.filter((step) => !direct.includes(step)).forEach((step) => rerunStepIds.add(step.id));
    }

    // A dependency graph advances each branch from its own durable binding,
    // so the livelock window must be evaluated from that binding too. The
    // serial path performs the same comparison against instance-level fields.
    // Convert a tripped advance into the ordinary branch-local failure shape:
    // close this packet honestly, record one resumable occurrence, create no
    // successor, and leave unrelated frontier packets untouched.
    const maxHops = spec.loop_guards?.max_hops;
    const maxHopsTripped =
      nextSteps.length > 0 &&
      exceedsMaxHops(packetBinding.hopCount, packetBinding.hopsBaseline, maxHops);
    const effectiveExit: WorkflowExitKind = maxHopsTripped ? "failed" : input.exit;
    const effectiveResultNote = maxHopsTripped
      ? `max_hops_exceeded: hop ${packetBinding.hopCount + 1} would exceed loop_guards.max_hops=${maxHops}`
      : input.resultNote;
    const effectiveClosureEvidence = maxHopsTripped
      ? {
          ...(input.closureEvidence ?? {}),
          max_hops_guard: {
            code: "max_hops_exceeded",
            maxHops,
            hopCount: packetBinding.hopCount,
            attemptedHop: packetBinding.hopCount + 1,
          },
        }
      : input.closureEvidence;
    if (maxHopsTripped) nextSteps = [];
    const isFailureOccurrence = effectiveExit === "failed" && (!mappedTarget || maxHopsTripped);
    const completedNow = effectiveExit === "done" || effectiveExit === "handoff";

    const evaluatedAt = this.now().toISOString();
    const emitted: PersistedEvent[] = [];
    let exceptionWake: ReturnType<WorkflowProjector["admitFailureException"]> | null = null;
    const createdPackets: ProjectedSuccessor[] = [];
    this.eventBus.withNotifyEnvelope((register) => {
      const addEvent = (event: PersistedEvent): void => { emitted.push(event); register(event); };
      // The caller's owner applies only to this step's own successors; a re-run keeps its step's configured owner.
      const plans = [
        ...this.planSuccessors(instance, spec, nextSteps.filter((step) => !rerunStepIds.has(step.id)), input.nextOwnerSession),
        ...this.planSuccessors(instance, spec, nextSteps.filter((step) => rerunStepIds.has(step.id))),
      ];
      const ownerPlans = nextSteps.map((step) => plans.find((plan) => plan.step === step)!);
      // A waiting exit parks the packet in place only when it routes nowhere; a mapped waiting moves on to its target.
      const parkedInPlace = effectiveExit === "waiting" && ownerPlans.length === 0;

      if (!alreadyClosed) {
        const closureOwner = ownerPlans.length === 1 ? ownerPlans[0]!.owner : null;
        const closure = effectiveExit === "handoff" && ownerPlans.length !== 1
          ? {
              state: "done" as const,
              closureReason: "no-follow-on",
              closureTarget: null,
              transitionNote: `workflow graph: ${input.actorSession} completed ${currentStep.id}; ${ownerPlans.length} successors projected transactionally`,
            }
          : workflowExitToQueueClosure(
              { ...input, exit: effectiveExit, resultNote: effectiveResultNote },
              closureOwner,
            );
        const updated = this.queueRepo.updateWithinTransaction({
          qitemId: input.currentPacketId,
          actorSession: input.actorSession,
          identityProvenance: input.identityProvenance ?? null,
          writerRuntime: input.writerRuntime,
          viaWorkflowVerb: true,
          state: closure.state,
          closureReason: closure.closureReason,
          closureTarget: closure.closureTarget ?? undefined,
          handedOffTo: closure.handedOffTo,
          blockedOn: closure.blockedOn,
          transitionNote: [closure.transitionNote, unansweredHumanGate].filter(Boolean).join("; "),
          wakeMaxSeconds: effectiveExit === "waiting" && ownerPlans.length === 0 ? currentStep.re_present_max_seconds : undefined,
          wakeProgressEvidence: input.closureEvidence,
          wakeAfterSeconds:
            effectiveExit === "waiting" && ownerPlans.length === 0
              ? currentStep.re_present_after_seconds
              : undefined,
          wakeMessage:
            effectiveExit === "waiting" && ownerPlans.length === 0 && currentStep.re_present_after_seconds !== undefined
              ? workflowWaitWakeMessage({
                  spec,
                  instance,
                  step: currentStep,
                  packetId: input.currentPacketId,
                  ownerSession: currentOwnerSession,
                })
              : undefined,
        });
        addEvent(updated.persistedEvent);
      }

      if (!parkedInPlace) {
        this.instanceStore.removeFrontierBinding(instance.instanceId, input.currentPacketId);
        if (this.watchdogJobsRepo) {
          disarmWorkflowKeepalive(
            this.watchdogJobsRepo,
            instance.instanceId,
            `workflow_packet_${effectiveExit}`,
            input.currentPacketId,
          );
        }
      }

      // For a join that dependency readiness released, each prerequisite and the packet and note of its latest
      // completion, this closure's included. A mapped route or a re-run starts a step without that readiness, so its
      // prerequisites' latest completions may be stale: they get no list.
      const prerequisiteResults = (step: WorkflowStepSpec) => mappedTarget || rerunStepIds.has(step.id)
        || (step.depends_on ?? []).length < 2 ? undefined
        : step.depends_on!.filter((stepId) => completed.has(stepId)).map((stepId) => {
          if (stepId === currentStep.id) return { stepId, packetId: input.currentPacketId, note: effectiveResultNote };
          const latest = trail.filter((entry) => entry.stepId === stepId
            && (entry.closureReason === "done" || entry.closureReason === "handoff")).at(-1);
          const note = latest?.closureEvidence?.[COMPLETION_RESULT_NOTE];
          return { stepId, packetId: latest?.priorQitemId ?? null, note: typeof note === "string" ? note : undefined };
        });
      createdPackets.push(...this.createSuccessors({
        instance, spec, plans: ownerPlans, actorSession: input.actorSession,
        identityProvenance: input.identityProvenance ?? null, writerRuntime: input.writerRuntime, chainOfRecord: [input.currentPacketId], addEvent,
        body: (plan) => workflowHandoffBody({
          library: this.guidanceLibrary,
          spec,
          instance,
          currentStep,
          nextStep: plan.step,
          actorSession: input.actorSession,
          resultNote: effectiveResultNote,
          prerequisiteResults: completedNow ? prerequisiteResults(plan.step) : undefined,
          gate: plan.gate,
          packetId: plan.packetId,
          ownerSession: plan.owner,
        }),
        binding: {
          branchDrive: packetBinding.branchDrive + (ownerPlans.length > 1 ? 1 : 0),
          hopCount: packetBinding.hopCount + 1,
          hopsBaseline: packetBinding.hopsBaseline,
        },
      }));

      if (isFailureOccurrence) {
        this.instanceStore.recordFailureOccurrence({
          instanceId: instance.instanceId,
          failedPacketId: input.currentPacketId,
          stepId: currentStep.id,
          branchDrive: packetBinding.branchDrive,
          hopCount: packetBinding.hopCount,
          hopsBaseline: packetBinding.hopsBaseline,
          failureReason: effectiveResultNote ?? null,
        });
        exceptionWake = this.admitFailureException(
          input, instance, spec, currentStep, effectiveResultNote ?? null, addEvent, input.currentPacketId,
        );
      }

      const remainingFrontier = instance.currentFrontier.filter((packetId) => packetId !== input.currentPacketId);
      const nextFrontier = parkedInPlace
        ? [...remainingFrontier, input.currentPacketId]
        : [...remainingFrontier, ...createdPackets.map((packet) => packet.qitemId)];
      const unresolvedCount = this.instanceStore.listFailureOccurrences(instance.instanceId, "unresolved").length;
      const packetRows = nextFrontier.map((packetId) => this.queueRepo.getById(packetId));
      const nextStatus: WorkflowInstance["status"] = nextFrontier.length > 0
        ? packetRows.every((packet) => packet?.state === "blocked") ? "waiting" : "active"
        : unresolvedCount > 0 ? "failed" : "completed";
      const nextBindings = this.instanceStore.listFrontierBindings(instance.instanceId);
      const singletonStep = nextBindings.length === 1 ? nextBindings[0]!.stepId : null;
      this.instanceStore.updateFrontier(instance.instanceId, nextFrontier, nextStatus, {
        bumpHopCount: createdPackets.length > 0,
        currentStepId: singletonStep ?? "clear",
        expectedVersion: instance.version,
        completedAt: nextStatus === "completed" || nextStatus === "failed" ? evaluatedAt : null,
        lastContinuationDecision: {
          exit: effectiveExit,
          actorSession: input.actorSession,
          closedPacket: input.currentPacketId,
          currentStep: currentStep.id,
          nextPackets: createdPackets.map((packet) => packet.qitemId),
        },
      });
      this.trailLog.record({
        instanceId: instance.instanceId,
        stepId: currentStep.id,
        stepRole: currentStep.actor_role,
        closedAt: evaluatedAt,
        closureReason: effectiveExit,
        closureEvidence: {
          ...(effectiveClosureEvidence ?? {}),
          next_qitem_ids: createdPackets.map((packet) => packet.qitemId),
          // A completion keeps its own result note, apart from the caller's evidence, so a join that a later
          // prerequisite releases still gets it. Written on every completion, so evidence can't supply it.
          ...(completedNow ? { [COMPLETION_RESULT_NOTE]: effectiveResultNote ?? null } : {}),
          ...(alreadyClosed ? { [QUEUE_ROW_ALREADY_CLOSED]: alreadyClosedRecord(input, alreadyClosed,
            createdPackets.map((packet) => packet.qitemId), createdPackets.map((packet) => packet.step.id),
            createdPackets.map((packet) => packet.owner)) } : {}),
        },
        actorSession: input.actorSession,
        nextQitemId: createdPackets[0]?.qitemId ?? null,
        priorQitemId: input.currentPacketId,
      });
      addEvent(this.eventBus.persistWithinTransaction({ type: "workflow.step_closed", instanceId: instance.instanceId, stepId: currentStep.id, closureReason: effectiveExit, actorSession: input.actorSession, priorQitemId: input.currentPacketId }));
      if (nextStatus === "completed") {
        addEvent(this.eventBus.persistWithinTransaction({ type: "workflow.completed", instanceId: instance.instanceId, workflowName: instance.workflowName }));
      } else if (nextStatus === "failed") {
        addEvent(this.eventBus.persistWithinTransaction({ type: "workflow.failed", instanceId: instance.instanceId, workflowName: instance.workflowName, reason: effectiveResultNote ?? "workflow_step_failed" }));
      }
      if (exceptionWake) this.queueRepo.assertTerminalClosureHasIntent(
        input.currentPacketId, exceptionWake.qitemId, exceptionWake.nudge,
      );
    });

    const failureWake = exceptionWake as ReturnType<WorkflowProjector["admitFailureException"]> | null;
    if (failureWake) await this.queueRepo.deliverWakeForSuccessor(
      failureWake.qitemId, failureWake.destinationSession, failureWake.nudge, input.actorSession,
    );
    for (const created of createdPackets) {
      await this.queueRepo.deliverWakeForSuccessor(created.qitemId, created.owner, created.nudge, input.actorSession);
    }
    return {
      instance: this.instanceStore.getByIdOrThrow(instance.instanceId),
      closurePriorPacketId: input.currentPacketId,
      closureReason: effectiveExit,
      nextQitemId: createdPackets[0]?.qitemId ?? null,
      nextOwnerSession: createdPackets[0]?.owner ?? null,
      nextStepId: createdPackets[0]?.step.id ?? null,
      nextQitemIds: createdPackets.map((packet) => packet.qitemId),
      nextStepIds: createdPackets.map((packet) => packet.step.id),
      emittedEventTypes: emitted.map((event) => event.type),
      ...withAdvisories([unansweredHumanGate, alreadyClosed ? alreadyClosedNotice(input.currentPacketId, alreadyClosed, input.exit) : undefined]),
    };
  }
}

/**
 * OPR.0.4.6.WF1 FR-5 (G-WF1-1, guard-ratified): the FULL
 * CLOSURE-INTENT IDENTITY predicate for waiting-replay absorption.
 * Every field that can change observable queue/trail/decision state
 * must match the stored decision exactly:
 *   exit=waiting · closedPacket · currentStep · actorSession ·
 *   resultNote (null ≡ absent) · blockedOn (normalized to the
 *   EFFECTIVE blocker — the shipped `external-gate` default applied
 *   before comparison, workflowExitToQueueClosure:waiting) ·
 *   closureEvidence (deep-equal against the stored TRAIL row's
 *   evidence, since that is where evidence lands).
 * Plus instance.status === waiting (checked by the caller).
 */
function matchesStoredWaitingDecision(
  instance: WorkflowInstance,
  input: ProjectStepInput,
  currentStepId: string,
  trailLog: WorkflowStepTrailLog,
): boolean {
  const stored = instance.lastContinuationDecision;
  if (!stored) return false;
  if (stored.exit !== "waiting") return false;
  if (stored.closedPacket !== input.currentPacketId) return false;
  if (stored.currentStep !== currentStepId) return false;
  if (stored.actorSession !== input.actorSession) return false;
  const storedNote = (stored.resultNote as string | null | undefined) ?? null;
  const inputNote = input.resultNote ?? null;
  if (storedNote !== inputNote) return false;
  const storedBlocker =
    ((stored.blockedOn as string | null | undefined) ?? null) ?? "external-gate";
  const inputBlocker = input.blockedOn ?? "external-gate";
  if (storedBlocker !== inputBlocker) return false;
  // closureEvidence lands in the trail row, not the decision — compare
  // against the most recent waiting close of this exact packet.
  const trail = trailLog.listForInstance(instance.instanceId);
  const storedRow = trail.find(
    (t) => t.priorQitemId === input.currentPacketId && t.closureReason === "waiting",
  );
  if (!storedRow) return false;
  return isDeepEqual(storedRow.closureEvidence ?? null, input.closureEvidence ?? null);
}

function withAdvisories(notices: Array<string | undefined>): { advisories?: string[] } {
  const advisories = notices.filter((notice): notice is string => Boolean(notice));
  return advisories.length ? { advisories } : {};
}

function isDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) =>
    isDeepEqual(
      (a as Record<string, unknown>)[k],
      (b as Record<string, unknown>)[k],
    ),
  );
}

/**
 * R2 fix (guard blocker 1): resolve the current step from durable
 * instance.currentStepId, NOT from trail order. The previous trail-based
 * inference produced wrong results for reused-frontier packets:
 * waiting → resume on same packet would skip a step, because the
 * waiting close wrote a trail row that the next inference treated as
 * "last step + 1".
 *
 * Falls back to the entry step ONLY when current_step_id is null
 * (instantiate didn't set it; defense-in-depth, not the production
 * path).
 *
 * Multi-active-frontier instances (parallel steps) remain a graduation;
 * v1 supports a single active frontier packet, so a single
 * current_step_id column suffices.
 */
function resolveCurrentStep(
  spec: WorkflowSpec,
  instance: WorkflowInstance,
): WorkflowStepSpec | null {
  if (instance.currentStepId) {
    return spec.steps.find((s) => s.id === instance.currentStepId) ?? null;
  }
  // Defense-in-depth: instance lacks current_step_id. Fall back to
  // entry step (matches behavior of pre-R2 instances if any survive).
  const entryRole = spec.entry?.role;
  return (
    spec.steps[0] ??
    (entryRole ? spec.steps.find((s) => s.actor_role === entryRole) ?? null : null) ??
    null
  );
}

/**
 * Resolve the next step. OPR.0.4.6.WF2 FR-1: when a `recordedExit` is
 * supplied AND the step's `next_hop.on` maps it, the MAPPED target wins
 * (the deterministic branch — same (spec, step, exit) → same target,
 * every time). Otherwise the structural default: the spec-authored
 * `next_hop.suggested_roles` edge, then declaration order.
 *
 * EXPORTED (OPR.0.4.6.WF1 FR-7): this is THE single routing seam —
 * the validator's reachability/cycle analysis runs over these exact
 * semantics (never a parallel re-implementation). The validator calls
 * it WITHOUT an exit for the structural default path and unions the
 * branch edges explicitly — one routing truth, no semantic fork.
 */
export function resolveNextStep(
  spec: WorkflowSpec,
  currentStep: WorkflowStepSpec,
  recordedExit?: WorkflowExitKind,
): WorkflowStepSpec | null {
  const mappedTargetId = recordedExit
    ? currentStep.next_hop?.on?.[recordedExit]
    : undefined;
  if (mappedTargetId !== undefined) {
    return spec.steps.find((s) => s.id === mappedTargetId) ?? null;
  }
  if (currentStep.next_hop?.mode === "forbid") return null;
  for (const role of currentStep.next_hop?.suggested_roles ?? []) {
    const target = spec.steps.find((s) => s.actor_role === role);
    if (target) return target;
  }
  if (currentStep.next_hop?.mode === "require") return null;
  const idx = spec.steps.findIndex((s) => s.id === currentStep.id);
  if (idx === -1) return null;
  return spec.steps[idx + 1] ?? null;
}

/**
 * OPR.0.4.6.FAC1 — resolve a ROLE to a live capable seat on the bound
 * rig, or throw LOUD-WITH-CANDIDATES (BR-5). The structured details
 * carry every evaluated candidate with its named disqualifier
 * (`not_live(lifecycleState=x)` / `runtime_mismatch(has≠needs)` /
 * `role_not_declared` / `adopted_seat_not_role_resolvable_v1`) so the
 * operator OR the WF-5 exception orchestrator can act; the
 * zero-candidate case gets its own named message. Thrown BEFORE any
 * side effect (the :199-221 validation-before-mutation discipline);
 * never a spawn, never auto-add_member, never a dead-seat route.
 */
function resolveRoleOnBoundRig(
  roleName: string,
  harness: string | undefined,
  roleCtx: RoleResolutionContext,
  stepId: string,
): string {
  const candidates = roleCtx.candidatesForRig();
  if (candidates === null) {
    throw new WorkflowProjectorError(
      "bound_rig_not_found",
      `cannot resolve role "${roleName}" for step "${stepId}": the instance's bound rig "${roleCtx.boundRig}" no longer resolves to a registered rig (torn down mid-run?). Recreate/import the rig under the same name, or instantiate a fresh run bound elsewhere.`,
      { stepId, role: roleName, boundRig: roleCtx.boundRig },
    );
  }
  const result = selectRoleSeat({ role: roleName, harness, candidates });
  if (result.seat) return result.seat;
  const declaring = result.disqualified.filter((c) => c.facts.role === roleName);
  if (declaring.length === 0) {
    throw new WorkflowProjectorError(
      "next_owner_unresolved",
      `cannot resolve role "${roleName}" for step "${stepId}" (no seats on rig "${roleCtx.boundRig}" declare role "${roleName}"). Add a member with role ${roleName} to rig ${roleCtx.boundRig} via rig add, declare role on an existing member, or add preferred_targets to the role in the spec.`,
      {
        stepId,
        role: roleName,
        boundRig: roleCtx.boundRig,
        candidates: result.disqualified,
      },
    );
  }
  throw new WorkflowProjectorError(
    "next_owner_unresolved",
    `cannot resolve a live capable seat for role "${roleName}" for step "${stepId}" on rig "${roleCtx.boundRig}". Candidates: ${declaring
      .map((c) => `${c.coordinate ?? c.logicalId} → ${c.disqualifier}`)
      .join(", ")}. Start/repair a role seat (see rig ps), add a member with role ${roleName} via rig add, or add preferred_targets to the role.`,
    {
      stepId,
      role: roleName,
      boundRig: roleCtx.boundRig,
      candidates: result.disqualified,
    },
  );
}

/** Preserve the old topology gate for template-looking rig names. Registered
 * literal names, including archived rigs, remain recordable as on main. */
export function assertBoundWorkflowTarget(target: string, queue: Pick<QueueRepository, "acceptsDestination">): void {
  if (target.startsWith("{pod}-")) {
    throw new QueueRepositoryError("unbound_destination_pod",
      `Workflow target ${target} requires a pod binding. Start the workflow with --pod <namespace> and --rig <name>, or use a concrete destination.`,
      { destinationSession: target });
  }
  const at = target.indexOf("@");
  if (at >= 0 && target.slice(at + 1).includes("{rig}") && !queue.acceptsDestination(target)) {
    throw new QueueRepositoryError("unknown_destination_rig",
      `Workflow target ${target} has an unregistered rig name containing {rig}. Bind a rig with --rig <name>, or use a concrete registered destination.`,
      { destinationSession: target });
  }
}

/**
 * Resolve a default owner for a step. v1 picks the first declared
 * preferred_target. OPR.0.4.6.WF2 FR-2: a step with a `harness:` pin
 * picks the first preferred_target whose node runtime matches the pin
 * instead; no match is a STRUCTURED routing failure naming the pin and
 * each candidate's actual runtime — never a silent mis-route to the
 * wrong harness. `runtimeOf` resolves a canonical session name to its
 * node's runtime column (null = not a managed node / unknown).
 *
 * OPR.0.4.6.FAC1: gains the optional bound-rig context — see the tier
 * comment in the body. Tier order (P2-6, guard-BLOCKING on deviation):
 *   1. explicit input.nextOwnerSession (caller-reconciled)
 *   2. gate compile (the caller branches there first)
 *   3. declared preferred_targets — TODAY'S path byte-for-byte
 *   4. NEW: role capability on the bound rig (no targets + bound only)
 *   5. null → the shipped next_owner_unresolved at the caller.
 *
 * Returns null only for the unpinned no-targets UNBOUND case (caller
 * must supply nextOwnerSession explicitly — unchanged v1 behavior).
 */
export function resolveDefaultOwner(
  spec: WorkflowSpec,
  step: WorkflowStepSpec,
  runtimeOf?: (session: string) => string | null,
  /** OPR.0.4.6.FAC1: the bound-rig resolution context. Present only for
   *  BOUND instances at LIVE resolution sites (projection next-step,
   *  gate compile, entry, resume) — never at the eager instantiate loop
   *  (guard B1: no eager live resolution of future steps). */
  roleCtx?: RoleResolutionContext,
): string | null {
  const role = spec.roles?.[step.actor_role];
  const targets = role?.preferred_targets ?? [];
  // OPR.0.4.6.FAC1 TIER 3 (the ONLY new tier; order is sacred — P2-6):
  // declared preferred_targets above stay TODAY'S code path
  // byte-for-byte and are NEVER liveness/inventory-filtered. Capability
  // resolution activates exclusively when the role declares ZERO
  // targets AND the instance is bound to a rig. Unbound no-target
  // behavior below stays byte-identical (null / "(none declared)").
  if (targets.length === 0 && roleCtx) {
    return resolveRoleOnBoundRig(step.actor_role, step.harness, roleCtx, step.id);
  }
  if (!step.harness) return targets[0] ?? null;
  if (!runtimeOf) {
    // Defense-in-depth: a pinned step must never resolve without
    // runtime awareness (that would be exactly the silent mis-route
    // FR-2 forbids). Production call sites always supply runtimeOf.
    throw new WorkflowProjectorError(
      "harness_pin_unverifiable",
      `step "${step.id}" pins harness "${step.harness}" but no runtime lookup is available to reconcile it — refusing to resolve an owner blind.`,
      { stepId: step.id, harness: step.harness },
    );
  }
  const candidates = targets.map((t) => ({ session: t, runtime: runtimeOf(t) }));
  const match = candidates.find((c) => c.runtime === step.harness);
  if (match) return match.session;
  const unresolvedPod = targets.find((target) => target.startsWith("{pod}-"));
  if (unresolvedPod) return unresolvedPod;
  throw new WorkflowProjectorError(
    "harness_pin_unsatisfied",
    `step "${step.id}" pins harness "${step.harness}" but no preferred_target of role "${step.actor_role}" runs it. Candidates: ${
      candidates.length === 0
        ? "(none declared)"
        : candidates.map((c) => `${c.session} → ${c.runtime ?? "unknown"}`).join(", ")
    }. Add a ${step.harness} seat to the role's preferred_targets, or change/remove the pin.`,
    {
      stepId: step.id,
      harness: step.harness,
      candidates: candidates.map((c) => ({ session: c.session, runtime: c.runtime })),
    },
  );
}

/**
 * OPR.0.4.6.WF2 FR-2: reconcile an EXPLICIT owner override against a
 * step's harness pin. An operator-supplied owner whose runtime does not
 * match the pin is rejected loud — an explicit override must never
 * silently defeat a declared pin.
 */
export function reconcileExplicitOwnerHarness(
  step: WorkflowStepSpec,
  explicitOwner: string,
  runtimeOf: (session: string) => string | null,
  /** "continuation": the owner is the closing session under next_owner: same_as_previous, not a supplied one. */
  ownerSource?: "continuation",
): void {
  if (!step.harness) return;
  const actual = runtimeOf(explicitOwner);
  if (actual !== step.harness) {
    const owner = ownerSource === "continuation"
      ? `the closing session ${explicitOwner} (next_owner: same_as_previous)`
      : `the explicitly supplied owner ${explicitOwner}`;
    throw new WorkflowProjectorError(
      "harness_pin_unsatisfied",
      `step "${step.id}" pins harness "${step.harness}" but ${owner} runs ${actual ?? "unknown (not a managed node)"}. Supply a ${step.harness} seat or change/remove the pin.`,
      { stepId: step.id, harness: step.harness, explicitOwner, actualRuntime: actual, ...(ownerSource === "continuation" ? { continuation: true } : {}) },
    );
  }
}

/**
 * R1 fix (guard blocker 1): translate a workflow exit into the Phase A
 * queue closure shape (state + closure_reason + closure_target +
 * handed_off_to / blocked_on metadata). Phase A's hot-potato closure
 * validation enforces the rules:
 *   - state=done requires closure_reason from DONE_CLOSURE_REASONS
 *   - handed_off_to / escalation also require closure_target
 *   - blocked_on records an active state=blocked park, never a done closure
 *
 * Mappings:
 *   handoff → state=handed-off, closure_reason=handed_off_to,
 *             closure_target+handed_off_to=<next-owner>
 *   waiting → state=blocked, closure_reason=blocked_on,
 *             closure_target+blocked_on=<blocker>
 *   done    → state=done, closure_reason=no-follow-on
 *   failed  → state=done, closure_reason=denied (workflow status=failed
 *             is set separately on the instance row)
 */
function workflowExitToQueueClosure(
  input: ProjectStepInput,
  resolvedNextOwner: string | null,
): {
  state: "handed-off" | "blocked" | "done";
  closureReason: string;
  closureTarget: string | null;
  handedOffTo?: string;
  blockedOn?: string;
  transitionNote: string;
} {
  switch (input.exit) {
    case "handoff": {
      if (!resolvedNextOwner) {
        // Defense-in-depth — projector validates this earlier and throws
        // next_owner_unresolved, so this branch is unreachable in practice.
        throw new WorkflowProjectorError(
          "next_owner_unresolved",
          "handoff exit requires a resolved next owner before queue closure",
        );
      }
      return {
        state: "handed-off",
        closureReason: "handed_off_to",
        closureTarget: resolvedNextOwner,
        handedOffTo: resolvedNextOwner,
        transitionNote: `workflow handoff to ${resolvedNextOwner}`,
      };
    }
    case "waiting": {
      const blocker = input.blockedOn ?? "external-gate";
      return {
        state: "blocked",
        closureReason: "blocked_on",
        closureTarget: blocker,
        blockedOn: blocker,
        transitionNote: `workflow waiting on ${blocker}`,
      };
    }
    case "done": {
      return {
        state: "done",
        closureReason: "no-follow-on",
        closureTarget: null,
        transitionNote: input.resultNote
          ? `workflow done: ${input.resultNote}`
          : "workflow done",
      };
    }
    case "failed": {
      return {
        state: "done",
        closureReason: "denied",
        closureTarget: input.resultNote ?? "workflow_step_failed",
        transitionNote: input.resultNote
          ? `workflow failed: ${input.resultNote}`
          : "workflow failed",
      };
    }
  }
}

/**
 * OPR.0.4.6.WF2 FR-5: the gate compiler — a declared step-level gate
 * resolves to LIVE 0.4.4 machinery by target kind. HUMAN target (the
 * shipped human-seat predicate) → a human-routed item (tier
 * `human-gate`) carrying the summary + evidence_ref the shipped write
 * path enforces, resolved by the shipped `resolve` verb. HANDLER-ROLE
 * target → an ordinary agent-routed item to the declared role's
 * resolved seat (no human-only enforcement fields forced on it). WF-2
 * builds the socket; WF-5 owns gate SEMANTICS.
 */
export interface GateCompileResult {
  destinationSession: string;
  /** Reserved for a future tier override; undefined = caller's default tier. */
  tier: string | undefined;
  summary: string | null;
  evidenceRef: string | null;
  kind: "human" | "handler-role";
  /** HUMAN targets: the human seat the packet parks blocked_on (the leg-1
   *  park the shipped `rig queue resolve` verb acts on — guard blocker 1:
   *  resolve requires state=blocked + human-seat blocked_on, so the gate
   *  item is created for the STEP OWNER and parked on the human, never
   *  minted as an unresolvable pending human-destined item). null for
   *  handler-role gates (ordinary agent routing, no park-on-human). */
  parkOn: string | null;
}

export function compileGate(
  spec: WorkflowSpec,
  gatedStep: WorkflowStepSpec,
  runtimeOf: (session: string) => string | null,
  /** OPR.0.4.6.FAC1: bound-rig context — threads capability resolution
   *  into BOTH gate paths (guard B3: the human-gate OWNER path and the
   *  handler-role DESTINATION branch are different code paths and each
   *  must carry it). Absent = shipped behavior byte-identical. */
  roleCtx?: RoleResolutionContext,
): GateCompileResult {
  const gate = gatedStep.gate;
  if (!gate) {
    throw new WorkflowProjectorError(
      "gate_missing",
      `compileGate called for step "${gatedStep.id}" which declares no gate`,
      { stepId: gatedStep.id },
    );
  }
  if (isHumanSeatSession(gate.target)) {
    // Defense-in-depth: the validator requires these at validate time;
    // the shipped human-park write path (validateHumanPark at the
    // blocked_on transition) enforces them again at park.
    if (!gate.summary || !gate.evidence_ref) {
      throw new WorkflowProjectorError(
        "gate_human_fields_missing",
        `step "${gatedStep.id}" gates on human seat ${gate.target} but is missing ${!gate.summary ? "summary" : "evidence_ref"} — a human-parked item requires both (the shipped human-route contract).`,
        { stepId: gatedStep.id, target: gate.target },
      );
    }
    // The packet belongs to the gated step's ROLE OWNER (the seat that
    // does the work once the human signs off) and PARKS blocked_on the
    // human seat — the exact leg-1 shape `rig queue resolve` unparks.
    // FAC-1 (guard B3 row 2a): the owner resolves through the full tier
    // stack — a bound instance's role-only gated step gets a rig-local
    // owner by capability.
    const owner = resolveDefaultOwner(spec, gatedStep, runtimeOf, roleCtx);
    if (!owner) {
      throw new WorkflowProjectorError(
        "gate_owner_unresolved",
        `step "${gatedStep.id}" gates on human seat ${gate.target} but its role "${gatedStep.actor_role}" declares no preferred_targets — the parked packet has no owner to resume after resolve. Add preferred_targets to the role.`,
        { stepId: gatedStep.id, target: gate.target, role: gatedStep.actor_role },
      );
    }
    return {
      destinationSession: owner,
      tier: undefined,
      summary: gate.summary,
      evidenceRef: gate.evidence_ref,
      kind: "human",
      parkOn: gate.target,
    };
  }
  const role = spec.roles?.[gate.target];
  if (!role) {
    throw new WorkflowProjectorError(
      "gate_target_unresolved",
      `step "${gatedStep.id}" gates on "${gate.target}" which is neither a human seat session nor a role declared in workflow.roles. Declare the role or use a human seat session (human@kernel form).`,
      { stepId: gatedStep.id, target: gate.target },
    );
  }
  const handlerTargets = role.preferred_targets ?? [];
  if (handlerTargets.length === 0) {
    // OPR.0.4.6.FAC1 (guard B3 row 2b — the branch that would silently
    // stay old-style if unthreaded): declared preferred_targets remain
    // the override tier byte-identically; when the handler role has NO
    // targets AND the instance is bound, the handler seat resolves by
    // capability on the bound rig (the step's harness pin binds the
    // ACTUAL routed destination — the WF-2 rev1-r2 contract); otherwise
    // the shipped loud failure stands.
    if (roleCtx) {
      const seat = resolveRoleOnBoundRig(gate.target, gatedStep.harness, roleCtx, gatedStep.id);
      return {
        destinationSession: seat,
        tier: undefined,
        summary: gate.summary ?? null,
        evidenceRef: gate.evidence_ref ?? null,
        kind: "handler-role",
        parkOn: null,
      };
    }
    throw new WorkflowProjectorError(
      "gate_handler_unresolved",
      `step "${gatedStep.id}" gates on handler role "${gate.target}" but that role declares no preferred_targets — the gate item has no seat to route to. Add preferred_targets to the role.`,
      { stepId: gatedStep.id, target: gate.target },
    );
  }
  // OPR.0.4.6.WF2 (rev1-r2 blocker): the step's harness pin binds the
  // packet's ACTUAL routed destination — for a handler gate, the handler
  // seat. FR-2's contract ("never a silent mis-route to the wrong
  // harness") admits no gated bypass: a pinned gated step routes to the
  // first handler preferred_target whose node runtime matches, or fails
  // structured naming the pin and every candidate's runtime.
  let seat: string;
  if (gatedStep.harness) {
    const candidates = handlerTargets.map((t) => ({ session: t, runtime: runtimeOf(t) }));
    const match = candidates.find((c) => c.runtime === gatedStep.harness);
    const unresolvedPod = handlerTargets.find((target) => target.startsWith("{pod}-"));
    if (!match && !unresolvedPod) {
      throw new WorkflowProjectorError(
        "harness_pin_unsatisfied",
        `step "${gatedStep.id}" pins harness "${gatedStep.harness}" and gates on handler role "${gate.target}", but no preferred_target of that role runs it. Candidates: ${candidates.map((c) => `${c.session} → ${c.runtime ?? "unknown"}`).join(", ")}. Add a ${gatedStep.harness} seat to the handler role's preferred_targets, or change/remove the pin.`,
        {
          stepId: gatedStep.id,
          harness: gatedStep.harness,
          gateTarget: gate.target,
          candidates: candidates.map((c) => ({ session: c.session, runtime: c.runtime })),
        },
      );
    }
    seat = match?.session ?? unresolvedPod!;
  } else {
    seat = handlerTargets[0]!;
  }
  return {
    destinationSession: seat,
    tier: undefined,
    summary: gate.summary ?? null,
    evidenceRef: gate.evidence_ref ?? null,
    kind: "handler-role",
    parkOn: null,
  };
}

export function workflowHumanGateGuidance(person: string): string[] {
  return [
    "A response or resumed packet is not approval. Read the recorded decision: a denial, question, condition, changed decision or authorized override retains that meaning. Successful resolve records attribution, not consent or authority.",
    `While the person has not answered, preserve this park: use the continuation with --exit waiting --blocked-on ${person}. Bare --exit waiting replaces the human blocker with an external gate.`,
  ];
}

/** The steps whose latest done or handoff completion still counts under `spec`'s dependencies. Ranked by trail append
 *  order, not closed_at, so a clock step-back can't reorder completions. A completion counts while each prerequisite's
 *  latest completion is older and still counts itself, so a step re-run through a routed exit sends every step after it
 *  round again, not only the next one; a prerequisite that never completed doesn't hold a step up. A completion whose
 *  exit the step routes straight to a later step (`next_hop.on`) skipped the steps on the dependency path between them,
 *  so it doesn't make their earlier completions stale; every other step after it still has to run after it. A route to a
 *  step that is newer than the step's latest completion sent it round again, so that completion doesn't count.
 *  `justCompleted` counts as the latest completion of all. */
export function completedStepIds(spec: WorkflowSpec, trail: ReadonlyArray<{ stepId: string; closureReason: string }>,
  justCompleted?: string): Set<string> {
  const stepById = new Map(spec.steps.map((step) => [step.id, step]));
  const completions = new Map<string, Array<{ rank: number; routedTo: string | undefined }>>();
  const latestRouteTo = new Map<string, number>();
  const add = (stepId: string, rank: number, routedTo: string | undefined) => {
    const list = completions.get(stepId);
    if (list) list.push({ rank, routedTo });
    else completions.set(stepId, [{ rank, routedTo }]);
    if (routedTo !== undefined) latestRouteTo.set(routedTo, rank);
  };
  // Whether `stepId` depends on `ancestor`, directly or through other steps.
  const dependsOn = (stepId: string, ancestor: string, seen = new Set<string>()): boolean => {
    if (seen.has(stepId)) return false;
    seen.add(stepId);
    return (stepById.get(stepId)?.depends_on ?? [])
      .some((dependency) => dependency === ancestor || dependsOn(dependency, ancestor, seen));
  };
  trail.forEach((entry, index) => {
    if (entry.closureReason === "done" || entry.closureReason === "handoff") {
      add(entry.stepId, index + 1, stepById.get(entry.stepId)?.next_hop?.on?.[entry.closureReason]);
    }
  });
  if (justCompleted !== undefined) add(justCompleted, trail.length + 1, undefined);
  const counts = new Map<string, boolean>();
  const visiting = new Set<string>();
  const stillCounts = (stepId: string): boolean => {
    const known = counts.get(stepId);
    if (known !== undefined) return known;
    if (visiting.has(stepId)) return false;
    visiting.add(stepId);
    const rank = completions.get(stepId)!.at(-1)!.rank;
    const result = (latestRouteTo.get(stepId) ?? 0) < rank
      && (stepById.get(stepId)?.depends_on ?? []).every((dependency) => {
        const dependencyCompletions = completions.get(dependency);
        if (dependencyCompletions === undefined) return true;
        // The prerequisite's latest completion that didn't route past this step, to a step that depends on it.
        const dependencyRank = dependencyCompletions
          .filter((completion) => completion.routedTo === undefined || !dependsOn(completion.routedTo, stepId))
          .at(-1)?.rank ?? 0;
        return dependencyRank < rank && stillCounts(dependency);
      });
    visiting.delete(stepId);
    counts.set(stepId, result);
    return result;
  };
  return new Set([...completions.keys()].filter(stillCounts));
}

function workflowHandoffBody(input: {
  library?: GuidanceInput["library"];
  spec: WorkflowSpec;
  instance: WorkflowInstance;
  /** The step whose closure projects this one; null for a revision, which names itself instead. */
  currentStep: WorkflowStepSpec | null;
  revision?: { operationKey: string; reason: string };
  nextStep: WorkflowStepSpec;
  actorSession: string;
  resultNote: string | undefined;
  /** For a join: each prerequisite's latest completed packet and its note. */
  prerequisiteResults?: Array<{ stepId: string; packetId: string | null; note: string | undefined }>;
  gate?: GateCompileResult | null;
  packetId: string;
  ownerSession: string;
}): string {
  const lines = [
    input.gate
      ? `### Workflow gate: ${input.spec.id}@${input.spec.version} step ${input.nextStep.id}`
      : `### Workflow handoff: ${input.spec.id}@${input.spec.version} step ${input.nextStep.id}`,
    "",
    `Workflow instance: ${input.instance.instanceId}`,
    input.currentStep
      ? `Prior step: ${input.currentStep.id} (${input.currentStep.actor_role}) closed by ${input.actorSession}`
      : `Projected by revision ${input.revision?.operationKey} (${input.actorSession}): every prerequisite of this step had completed. Decision: ${input.revision?.reason}`,
    `This step: ${input.nextStep.id} (${input.nextStep.actor_role})`,
  ];
  if (input.gate) {
    lines.push(
      `Gate: ${input.gate.kind === "human" ? "human sign-off" : "handler-role check"} — the workflow is PARKED (waiting) until this item is resolved/closed; the flow then continues from this step.`,
    );
    if (input.gate.kind === "human") lines.push(...workflowHumanGateGuidance(input.gate.parkOn!));
    if (input.gate.summary) lines.push(`Ask: ${input.gate.summary}`);
    if (input.gate.evidenceRef) lines.push(`Evidence: ${input.gate.evidenceRef}`);
  }
  if (input.nextStep.objective) {
    lines.push(`Objective: ${input.nextStep.objective}`);
  }
  if (input.resultNote) {
    lines.push("", `Prior step note: ${input.resultNote}`);
  }
  if (input.prerequisiteResults) {
    lines.push("", "Prerequisite results:", ...input.prerequisiteResults.map((result) =>
      `- ${result.stepId}: packet ${result.packetId ?? "not recorded"}${result.note ? `, note: ${result.note}` : ""}`));
  }
  return withWorkflowContinuation({
    body: lines.join("\n"),
    contextRefs: input.spec.context_refs,
    binding: input.instance.lifecycleBinding,
    library: input.library,
    instanceId: input.instance.instanceId,
    packetId: input.packetId,
    ownerSession: input.ownerSession,
    step: input.nextStep,
  });
}

function validateAcceptance(
  step: WorkflowStepSpec,
  input: ProjectStepInput,
  instance: WorkflowInstance,
  sourcePath: string,
): ProofSubjectRead | undefined {
  if (!step.acceptance) return;
  if (input.exit === "waiting") return readWorkflowProofSubject(step, instance, sourcePath);
  const raw = input.closureEvidence?.acceptance;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkflowProjectorError(
      "acceptance_payload_required",
      `step "${step.id}" is an acceptance gate; delivery, a terminal producer row, or a liveness wake cannot advance it. Supply closureEvidence.acceptance with candidate, verdict, and evidence_ref.`,
      { instanceId: instance.instanceId, stepId: step.id },
    );
  }
  const payload = raw as Record<string, unknown>;
  const mismatches: Record<string, { expected: unknown; actual: unknown }> = {};
  if (payload.candidate !== step.acceptance.candidate) {
    mismatches.candidate = { expected: step.acceptance.candidate, actual: payload.candidate ?? null };
  }
  if (typeof payload.verdict !== "string" || !step.acceptance.verdicts.includes(payload.verdict)) {
    mismatches.verdict = { expected: step.acceptance.verdicts, actual: payload.verdict ?? null };
  }
  if (payload.evidence_ref !== step.acceptance.evidence_ref) {
    mismatches.evidence_ref = { expected: step.acceptance.evidence_ref, actual: payload.evidence_ref ?? null };
  }
  if (Object.keys(mismatches).length > 0) {
    throw new WorkflowProjectorError(
      "acceptance_payload_mismatch",
      `step "${step.id}" acceptance payload does not match its declared candidate/verdict/evidence contract`,
      { instanceId: instance.instanceId, stepId: step.id, mismatches },
    );
  }
  return readWorkflowProofSubject(step, instance, sourcePath);
}

/** The instance's slice binding wins. Only unbound steps use the authored scope; failure is advisory unknown. */
export function readWorkflowProofSubject(step: WorkflowStepSpec, instance: WorkflowInstance, sourcePath: string): ProofSubjectRead | undefined {
  const subject = step.acceptance?.proof_subject;
  if (!subject) return undefined;
  let ref = typeof subject.ref === "string" ? subject.ref : "";
  let scope: string | null = null;
  const unknown = (reason: string): ProofSubjectRead => ({ ref, scope, state: "unknown", reason, judgment: null });
  try {
    if (!ref.trim()) return unknown("No resolvable subject file ref is recorded");
    ref = path.resolve(path.dirname(sourcePath), ref);
    const slices = instance.scope?.stepSlices;
    if (slices && Object.hasOwn(slices, step.id)) {
      const sources: unknown = instance.lifecycleBinding?.sources;
      const members = Array.isArray(sources) ? sources.filter((s: unknown): s is { kind: "slice"; path: string } =>
        s !== null && typeof s === "object" && "kind" in s && s.kind === "slice" && "path" in s && typeof s.path === "string" && path.isAbsolute(s.path)) : [];
      const manifests = [...new Set(members.map(s => path.dirname(s.path)).filter(dir => path.basename(dir) === slices[step.id]))]
        .map(dir => path.join(dir, "slice.yaml"));
      if (manifests.length !== 1) return unknown("The mapped slice has no unique recorded member path");
      const manifest = manifests[0]!;
      scope = path.dirname(manifest);
      const mission = Array.isArray(sources) ? sources.find((s: unknown): s is { kind: "mission"; path: string } =>
        s !== null && typeof s === "object" && "kind" in s && s.kind === "mission" && "path" in s && typeof s.path === "string" && path.isAbsolute(s.path)) : undefined;
      if (!mission) return unknown("The mapped slice has no recorded mission source");
      const missionDir = path.dirname(mission.path), relative = path.relative(missionDir, scope);
      if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep))
        return unknown("The mapped slice is outside its recorded mission");
      // Reuse the proof resolver's real-path containment check before reading the bound slice's ledger.
      if (resolveProofScope(missionDir, scope) !== scope)
        return unknown("The mapped slice no longer has its recorded path");
      const currentManifest = path.join(scope, "slice.yaml");
      if (lstatSync(currentManifest).isSymbolicLink() || realpathSync(currentManifest) !== manifest)
        return unknown("The mapped slice manifest no longer has its recorded path");
    } else if (subject.scope) scope = path.resolve(path.dirname(sourcePath), subject.scope);
    else return unknown("No slice binding or explicit proof subject scope is recorded");
    return readProofSubject(scope, ref);
  } catch { return unknown("Subject ref or selected slice judgments cannot be read"); }
}
