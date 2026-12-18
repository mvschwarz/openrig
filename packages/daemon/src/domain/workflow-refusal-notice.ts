import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { QueueRepositoryError, type QueueRepository, type QueueItem } from "./queue-repository.js";
import type { ExceptionRoute } from "./workflow-exception-router.js";
import {
  workflowHumanDestination,
  WorkflowHumanDestinationError,
  type WorkflowHumanDestination,
} from "./workflow-human-destination.js";
import { WORKFLOW_EXCEPTION_TAG_ROWS } from "./workflow-exception.js";
import { WorkflowInstanceError } from "./workflow-instance-store.js";
import { assertBoundWorkflowTarget, renderWorkflowProjectCommand, WorkflowProjectorError } from "./workflow-projector.js";
import { packetScopeTags } from "./workflow-scope.js";
import type { WorkflowInstance, WorkflowStepSpec } from "./workflow-types.js";

// A refused operation on a known workflow instance, reported to the instance's owner.
//
// The refused operation's transaction has already rolled back. This reads the committed state back and sends the owner
// one queue item: what was attempted, why it was refused, the committed state, and one supported next action. It uses
// the failed-step notice's shape and owner route (the `unmapped_failed` dial position, its human fallback and its
// write-gate fallback), tagged `exception:operation_refused`. That tag marks a refused request, not a fourth detection
// class: the closed taxonomy in workflow-exception.ts and the spec's routing keys are unchanged.
//
// The caller's answer stays the refusal. This adds what it learned (committed state, next action, notice outcome) to
// the refusal's details; nothing is retried, aborted, restarted or rerouted.
//
// One notice per (instance, operation, refusal code, instance status and version): a repeat at that status and version
// finds the same row, open or closed, and writes nothing (no second row, no second wake). An open failed-step notice
// for the instance already holds its owner's obligation, so the answer names that notice instead of sending a second.
// A terminal instance has nothing left running, so it gets no notice. With no owner the route can name, no notice is
// created and the answer says why.

/** The instance operations whose refusal is reported: every one that changes a known instance. */
export type RefusedWorkflowOperation = "abort" | "route" | "resume" | "project" | "revise";

/** The tag a refused-operation notice carries beside the shared exception identity tags. */
export const OPERATION_REFUSED_TAG = "exception:operation_refused";

/** The committed state read back after the refusal rolled back (the shape of WorkflowRuntime.inspect). */
export interface WorkflowRefusalReadback {
  instance: WorkflowInstance;
  frontier: Array<{
    packetId: string;
    stepId: string | null;
    ownerSession: string | null;
    queueState: string | null;
    targetedAction: "project" | "route" | "indeterminate";
    acceptance: WorkflowStepSpec["acceptance"] | null;
  }>;
  failures: Array<{ occurrenceId: string; stepId: string; status: "unresolved" | "resolved"; targetedAction: "resume" | "none" }>;
  unknowns: string[];
}

export interface WorkflowRefusalAnswer {
  /** The instance as committed after the refusal; null when it could not be read back. */
  committedState: {
    status: WorkflowInstance["status"];
    version: number;
    livePackets: Array<{ packetId: string; stepId: string | null; ownerSession: string | null; queueState: string | null }>;
    unresolvedFailures: Array<{ occurrenceId: string; stepId: string }>;
    unknowns?: string[];
  } | null;
  /** One action the committed state supports. Resume only for a failed instance or unresolved failure, never terminal. */
  nextAction: { action: "inspect" | "project" | "resume"; command: string } | null;
  ownerNotice: {
    state: "created" | "reused" | "not_needed" | "owner_unresolved" | "not_recorded";
    /** Which notice holds the owner's obligation: this refusal's own, or the instance's open failed-step notice. */
    kind?: "operation_refused" | "failed_step";
    qitemId?: string;
    ownerSession?: string;
    noticeState?: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

/** Refusals the workflow and queue raise by name. Anything else (an internal error) keeps its own path. */
export function isWorkflowOperationRefusal(error: unknown): error is WorkflowProjectorError | WorkflowInstanceError | QueueRepositoryError {
  return error instanceof WorkflowProjectorError || error instanceof WorkflowInstanceError || error instanceof QueueRepositoryError;
}

/** Refusals that only ask the caller to correct its own request: name a packet or occurrence the instance has, choose an
 *  allowed exit, supply the step's receipt or acceptance payload, inspect a revision again, or stop replaying a decision
 *  with different bytes. They change nothing and leave the instance as it was; the remedy is the caller's corrected
 *  request, which only the caller can make. They keep their existing answer and notify no one. Every other refusal of a
 *  known instance is reported. */
const REQUEST_CORRECTIONS = new Set([
  "packet_not_on_frontier", "frontier_packet_required", "next_owner_ambiguous", "exit_not_allowed", "lifecycle_receipt_required",
  "failure_occurrence_required", "failure_occurrence_not_unresolved", "failure_occurrence_replay_conflict", "instance_not_failed",
  "lifecycle_revision_conflict",
]);
export function isRequestCorrection(code: string): boolean {
  return REQUEST_CORRECTIONS.has(code) || code.startsWith("acceptance_");
}

/** The same refusal, carrying the answer in its details, which the workflow routes return beside the error code. */
export function withRefusalAnswer(error: WorkflowProjectorError | WorkflowInstanceError | QueueRepositoryError, answer: WorkflowRefusalAnswer): Error {
  const added = { committedState: answer.committedState, nextAction: answer.nextAction, ownerNotice: answer.ownerNotice };
  const wrapped = error instanceof QueueRepositoryError
    ? new QueueRepositoryError(error.code, error.message, { ...(error.meta ?? {}), ...added })
    : error instanceof WorkflowInstanceError
      ? new WorkflowInstanceError(error.code, error.message, { ...(error.details ?? {}), ...added })
      : new WorkflowProjectorError(error.code, error.message, { ...(error.details ?? {}), ...added });
  wrapped.stack = error.stack;
  return wrapped;
}

/** The notice id for one refusal against one committed state. */
export function refusalNoticeId(instance: Pick<WorkflowInstance, "instanceId" | "status" | "version">, operation: RefusedWorkflowOperation, code: string): string {
  const key = [instance.instanceId, operation, code, instance.status, String(instance.version)].join("\0");
  return `qitem-workflow-refusal-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

/** One action the committed state supports, using the same targeted actions `rig workflow show` reports. The operation
 *  that was just refused is never the advice: inspecting shows why, and what else the instance supports. */
export function supportedNextAction(view: WorkflowRefusalReadback, refused?: RefusedWorkflowOperation): NonNullable<WorkflowRefusalAnswer["nextAction"]> {
  const { instance } = view;
  const id = instance.instanceId;
  const inspect = { action: "inspect" as const, command: `rig workflow show ${id}` };
  if (instance.status === "completed" || instance.status === "aborted") return inspect;
  if (refused === "resume") return inspect;
  const resumable = view.failures.filter((failure) => failure.targetedAction === "resume");
  if (resumable.length === 1) return { action: "resume", command: `rig workflow resume ${id} --occurrence ${resumable[0]!.occurrenceId}` };
  if (resumable.length > 1) return inspect;
  if (instance.status === "failed") {
    // A serial failure records its step on the instance; resume re-drives from it.
    const failedStep = (instance.lastContinuationDecision as { currentStep?: unknown } | null)?.currentStep;
    return typeof failedStep === "string" && failedStep ? { action: "resume", command: `rig workflow resume ${id}` } : inspect;
  }
  const [only] = view.frontier;
  if (refused !== "project" && view.frontier.length === 1 && only!.targetedAction === "project" && only!.stepId) {
    return {
      action: "project",
      command: renderWorkflowProjectCommand({
        instanceId: id,
        packetId: only!.packetId,
        step: { id: only!.stepId, ...(only!.acceptance ? { acceptance: only!.acceptance } : {}) },
        binding: instance.lifecycleBinding,
      }),
    };
  }
  return inspect;
}

function describeCommittedState(view: WorkflowRefusalReadback): NonNullable<WorkflowRefusalAnswer["committedState"]> {
  return {
    status: view.instance.status,
    version: view.instance.version,
    livePackets: view.frontier.map(({ packetId, stepId, ownerSession, queueState }) => ({ packetId, stepId, ownerSession, queueState })),
    unresolvedFailures: view.failures.filter((failure) => failure.status === "unresolved")
      .map(({ occurrenceId, stepId }) => ({ occurrenceId, stepId })),
    ...(view.unknowns.length > 0 ? { unknowns: view.unknowns } : {}),
  };
}

const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The instance's open failed-step notice, oldest first: it already holds the owner's obligation for this instance. */
function openFailedStepNotice(db: Database.Database, queueRepo: QueueRepository, instanceId: string): QueueItem | null {
  const row = db.prepare(`SELECT qitem_id FROM queue_items
    WHERE state IN ('pending','in-progress','blocked') AND ${WORKFLOW_EXCEPTION_TAG_ROWS} AND json_valid(tags)
      AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'workflow-exception')
      AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'exception:unmapped_failed')
      AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
    ORDER BY ts_created, qitem_id LIMIT 1`).get(`instance:${instanceId}`) as { qitem_id: string } | undefined;
  return row ? queueRepo.getById(row.qitem_id) : null;
}

function reused(item: QueueItem, scope: { operation: string; code: string; status: string; version: number }): WorkflowRefusalAnswer["ownerNotice"] {
  return {
    state: "reused",
    kind: "operation_refused",
    qitemId: item.qitemId,
    ownerSession: item.destinationSession,
    noticeState: item.state,
    message: `This ${scope.operation} refusal (${scope.code}) of the instance at ${scope.status}, version ${scope.version}, already has notice ${item.qitemId} (${item.state}) for ${item.destinationSession}; nothing new was sent. The notice shows the instance as it was when sent; committedState here is the current read.`,
  };
}

export async function reportWorkflowOperationRefusal(input: {
  db: Database.Database;
  queueRepo: QueueRepository;
  operation: RefusedWorkflowOperation;
  instanceId: string;
  /** What was attempted, in words the owner can act on (the command, who ran it, and its reason). */
  attempted: string;
  actorSession: string;
  identityProvenance?: string | null;
  writerRuntime?: string;
  refusal: { code: string; message: string };
  /** Reads the committed state; called after the refused transaction rolled back. */
  readBack: () => WorkflowRefusalReadback;
  /** The failed-step notice's owner route for this instance; null when its spec is not cached. */
  resolveRoute: (instance: WorkflowInstance) => ExceptionRoute | null;
  humanFallbackSeat?: WorkflowHumanDestination;
}): Promise<WorkflowRefusalAnswer> {
  let view: WorkflowRefusalReadback;
  try {
    view = input.readBack();
  } catch (error) {
    return {
      committedState: null,
      nextAction: null,
      ownerNotice: {
        state: "not_recorded",
        message: `No owner notice was created: the committed state could not be read back after the refusal (${messageOf(error)}). Inspect it with rig workflow show ${input.instanceId}.`,
      },
    };
  }
  const { instance } = view;
  const committedState = describeCommittedState(view);
  const nextAction = supportedNextAction(view, input.operation);
  const answer = (ownerNotice: WorkflowRefusalAnswer["ownerNotice"]): WorkflowRefusalAnswer => ({ committedState, nextAction, ownerNotice });
  if (instance.status === "completed" || instance.status === "aborted") {
    return answer({ state: "not_needed", message: `No owner notice: the instance is already ${instance.status}, so nothing is left running.` });
  }

  const qitemId = refusalNoticeId(instance, input.operation, input.refusal.code);
  const scope = { operation: input.operation, code: input.refusal.code, status: instance.status, version: instance.version };
  const existing = input.queueRepo.getById(qitemId);
  if (existing) return answer(reused(existing, scope));
  const failedStep = openFailedStepNotice(input.db, input.queueRepo, instance.instanceId);
  if (failedStep) {
    return answer({
      state: "reused",
      kind: "failed_step",
      qitemId: failedStep.qitemId,
      ownerSession: failedStep.destinationSession,
      noticeState: failedStep.state,
      message: `The instance's open failed-step notice ${failedStep.qitemId} (${failedStep.state}) for ${failedStep.destinationSession} already holds its owner's obligation; no second notice was sent.`,
    });
  }

  const live = committedState.livePackets.length === 0 ? "none"
    : committedState.livePackets.map((packet) => `${packet.packetId} step ${packet.stepId ?? "?"} held by ${packet.ownerSession ?? "?"} (${packet.queueState ?? "no queue row"})`).join("; ");
  const evidenceRef = `rig workflow trace ${instance.instanceId}`;
  const summary = `workflow ${input.operation} refused for instance ${instance.instanceId} (${input.refusal.code}); the instance is still ${instance.status}`;
  const body = [
    "WORKFLOW EXCEPTION (operation_refused)",
    `workflow: ${instance.workflowName} v${instance.workflowVersion}`,
    `instance: ${instance.instanceId}`,
    `attempted: ${oneLine(input.attempted)}`,
    `refused: ${input.refusal.code}: ${oneLine(input.refusal.message)}`,
    `committed state: ${instance.status} at version ${instance.version}; the refused request wrote nothing`,
    `live packets: ${live}`,
    ...(committedState.unresolvedFailures.length > 0
      ? [`unresolved failures: ${committedState.unresolvedFailures.map((failure) => `${failure.occurrenceId} at step ${failure.stepId}`).join("; ")}`]
      : []),
    ...(view.unknowns.length > 0 ? [`unknown: ${view.unknowns.join("; ")}`] : []),
    `evidence: ${evidenceRef}`,
    `next: ${nextAction.command}`,
    "This notice reports the refusal. OpenRig did not retry, abort, restart or reroute anything.",
  ].join("\n");
  const tags = [
    "workflow-exception",
    `workflow:${instance.workflowName}`,
    `instance:${instance.instanceId}`,
    OPERATION_REFUSED_TAG,
    `occurrence:${qitemId}`,
    ...packetScopeTags(instance, null),
  ];

  let createdNew = false;
  const create = (destination: string, tier: string, toPerson: boolean) => {
    assertBoundWorkflowTarget(destination, input.queueRepo);
    return input.queueRepo.create({
      qitemId,
      sourceSession: input.actorSession,
      identityProvenance: input.identityProvenance ?? null,
      writerRuntime: input.writerRuntime,
      destinationSession: destination,
      body,
      priority: "urgent",
      // OpenRig's own report of the refusal: it wakes as OpenRig's, as the stuck-work notice does.
      wakeTrigger: "openrig",
      tier,
      tags,
      summary,
      evidenceRef,
      ...(toPerson ? { humanAlert: true } : {}),
    }, undefined, (created) => { createdNew = created; });
  };
  try {
    const route = input.resolveRoute(instance) ?? {
      position: "fallback" as const,
      destinationSession: workflowHumanDestination(input.humanFallbackSeat),
      tier: "human-gate",
      humanRouted: true,
      resolvedVia: "engine-default" as const,
    };
    let created: QueueItem;
    if (!route.humanRouted && !input.queueRepo.acceptsDestination(route.destinationSession)) {
      created = await create(workflowHumanDestination(input.humanFallbackSeat), "human-gate", true);
    } else {
      try {
        created = await create(route.destinationSession, route.tier, route.humanRouted);
      } catch (error) {
        // As for a failed step: only an unavailable agent rig falls back to the registered person.
        if (!(error instanceof QueueRepositoryError) || error.code !== "unknown_destination_rig" || route.humanRouted) throw error;
        created = await create(workflowHumanDestination(input.humanFallbackSeat), "human-gate", true);
      }
    }
    if (!createdNew) return answer(reused(created, scope));
    return answer({
      state: "created",
      kind: "operation_refused",
      qitemId: created.qitemId,
      ownerSession: created.destinationSession,
      noticeState: created.state,
      message: `Notice ${created.qitemId} sent to ${created.destinationSession}, the owner this workflow's exception routing names.`,
    });
  } catch (error) {
    // An identical refusal running at the same moment may have written the same notice first.
    const raced = input.queueRepo.getById(qitemId);
    if (raced) return answer(reused(raced, scope));
    const unresolved = error instanceof WorkflowHumanDestinationError
      || (error instanceof QueueRepositoryError && (error.code === "unbound_destination_pod" || error.code === "unknown_destination_rig"));
    const details = error instanceof WorkflowHumanDestinationError ? error.details
      : error instanceof QueueRepositoryError ? { code: error.code, ...(error.meta ?? {}) } : undefined;
    return answer({
      state: unresolved ? "owner_unresolved" : "not_recorded",
      message: unresolved
        ? `No owner notice was created: no owner could be resolved for this instance, and no recipient was invented. Why: ${messageOf(error)}`
        : `No owner notice was created: ${messageOf(error)}`,
      ...(details ? { details } : {}),
    });
  }
}
