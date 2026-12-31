import type { PodRigInstantiator, AddMemberOutcome } from "./rigspec-instantiator.js";
import type { ClaimService, ReconcileSessionOutcome } from "./claim-service.js";
import type { SeatSkillPaths } from "./seat-skill-storage.js";
import type { RigRepository } from "./rig-repository.js";
import { addRigEdge, removeRigEdge, type EdgeOpOutcome } from "./rig-edge-ops.js";
import type { RecordCreated } from "./operation-correlation.js";

/**
 * Topology-mutation converge spine (OPR.0.3.3.24, AC-6 scaffold).
 *
 * The reconciler model is: diff(declaredSpec, liveTopology) -> Op[]; converge(op)
 * applies each supported op: member addition, session reconciliation and
 * edge-only mutation. Member addition uses the create-node + launch-binding
 * primitives; edge operations only change persisted topology. The Op union
 * is COMPLETE-shaped (all reshape kinds typed) and the differ CLASSIFIES the
 * full set, but the identity-migrating kinds (remove/move/fork/change_runtime)
 * are CLASSIFIED-deferred to the 0.4.0 identity theme: they migrate or clone an
 * existing seat's identity (logical-id re-key + continuity_state migration +
 * queue re-route), which add_member deliberately does not.
 *
 * This is a SCAFFOLD, not a reconciler build: there is no `rig apply` loop here
 * (that is a design sketch this release). converge() never silently skips an
 * unsupported op — it reports it honestly as "detected, not yet supported".
 */

/** The complete topology-mutation op-kind set. */
export type TopologyOp =
  | { kind: "add_member"; pod: string; member: Record<string, unknown>; edges?: Array<{ from: string; to: string; kind: string }> }
  // OPR.0.3.4.3 — adopt a live hand-resumed canonical session back into its
  // persisted node WITHOUT launch/kill/input (the no-launch reconcile path).
  // An imperative REPAIR op: not derivable from a declarative membership diff
  // (the node already exists; only the live-binding projection is stale), so
  // diffTopology does not classify it — convergeOp applies it directly.
  | { kind: "reconcile_session"; sessionName: string; rigId?: string; logicalId?: string; repairMissingPane?: boolean; repairLaunchOwnership?: boolean }
  | { kind: "remove_member"; logicalId: string }
  | { kind: "move_member"; logicalId: string; toPod: string }
  | { kind: "fork_member"; logicalId: string; toMember: string }
  | { kind: "change_runtime"; logicalId: string; runtime: string }
  // One typed edge on an existing rig, between two seats by logical id. Imperative, like reconcile_session:
  // diffTopology compares members only, so it never emits these; an operator applies exactly the edge it chose,
  // and removes one by the id the add returned.
  | { kind: "add_edge"; from: string; to: string; edgeKind: string; plan?: boolean }
  | { kind: "remove_edge"; edgeId: string; plan?: boolean };

export type TopologyOpKind = TopologyOp["kind"];

/** The op-kinds converge() implements this release. The rest are classified-deferred. */
export const SUPPORTED_OP_KINDS: readonly TopologyOpKind[] = ["add_member", "reconcile_session", "add_edge", "remove_edge"];

export function isSupportedOpKind(kind: TopologyOpKind): boolean {
  return SUPPORTED_OP_KINDS.includes(kind);
}

/** Honest message for a classified-but-unsupported op-kind (never silently skipped). */
export const DEFERRED_OP_REASON = "detected, not yet supported in this release";

export type ConvergeResult =
  | { kind: "add_member"; supported: true; outcome: AddMemberOutcome }
  | { kind: "reconcile_session"; supported: true; outcome: ReconcileSessionOutcome }
  | { kind: "add_edge" | "remove_edge"; supported: true; outcome: EdgeOpOutcome }
  | { kind: TopologyOpKind; detected: true; supported: false; reason: string };

/** A member as DECLARED in the desired spec (one pod-scoped member fragment). */
export interface DeclaredMember {
  pod: string;
  id: string;
  runtime: string;
  fragment: Record<string, unknown>;
}

/** A member as it exists LIVE in the rig today. */
export interface LiveMember {
  logicalId: string;
  runtime: string;
}

/**
 * Classify the difference between the declared members and the live topology
 * into the complete op-kind set. Scaffold semantics:
 *   - declared but not live              -> add_member        (IMPLEMENTED)
 *   - live but not declared              -> remove_member     (classified-deferred)
 *   - present in both, runtime differs   -> change_runtime    (classified-deferred)
 *
 * move_member and fork_member are part of the Op union (complete-shaped) but are
 * NOT auto-derivable from a flat declarative membership diff: a move is
 * indistinguishable from remove+add without stable-identity tracking, and a fork
 * is imperative-only (no declarative trigger). Detecting them needs the 0.4.0
 * identity model (durable state keyed on the stable node-id). convergeOp still
 * classifies them honestly when handed one directly.
 */
export function diffTopology(declared: DeclaredMember[], live: LiveMember[]): TopologyOp[] {
  const ops: TopologyOp[] = [];
  const liveById = new Map(live.map((m) => [m.logicalId, m]));
  const declaredIds = new Set(declared.map((m) => `${m.pod}.${m.id}`));

  for (const m of declared) {
    const qualifiedId = `${m.pod}.${m.id}`;
    const liveMatch = liveById.get(qualifiedId);
    if (!liveMatch) {
      ops.push({ kind: "add_member", pod: m.pod, member: m.fragment });
    } else if (liveMatch.runtime !== m.runtime) {
      ops.push({ kind: "change_runtime", logicalId: qualifiedId, runtime: m.runtime });
    }
  }

  for (const m of live) {
    if (!declaredIds.has(m.logicalId)) {
      ops.push({ kind: "remove_member", logicalId: m.logicalId });
    }
  }

  return ops;
}

/** The domain services the converge boundary composes per op kind (OPR.0.3.4.3:
 *  the spine grew a second implemented op, so convergeOp takes a deps object —
 *  add_member runs on the instantiator, reconcile_session on the claim service's
 *  no-input reconcile binding). */
export interface ConvergeDeps {
  instantiator: PodRigInstantiator;
  /** Required for reconcile_session ops; add_member-only callers may omit it. */
  claimService?: ClaimService;
  /** Required for edge-only ops. */
  rigRepo?: RigRepository;
}

/**
 * Apply a single topology op. `add_member` runs the extracted create-node +
 * launch-binding seam via PodRigInstantiator.addMemberToPod; `reconcile_session`
 * runs ClaimService.reconcileSession — the NO-LAUNCH, NO-INPUT adopt of a live
 * hand-resumed session into its persisted node (never reaches NodeLauncher.
 * launchNode or any pane-input primitive). Every other kind is reported honestly
 * as detected-but-unsupported (NEVER silently skipped). The agent-ergonomics
 * (json + honest 3-part errors) the CLI and MCP expose live ON this converge
 * boundary, so future verbs inherit human/agent parity.
 */
export async function convergeOp(
  deps: ConvergeDeps,
  rigId: string,
  op: TopologyOp,
  rigRoot: string,
  opts?: { cwdOverride?: string; launchAdditionsFrom?: SeatSkillPaths; recordCreated?: RecordCreated; onSessionRegistered?: (sessionId: string) => void },
): Promise<ConvergeResult> {
  switch (op.kind) {
    case "add_member": {
      const outcome = await deps.instantiator.addMemberToPod(rigId, op.pod, op.member, rigRoot, {
        cwdOverride: opts?.cwdOverride,
        ...(opts?.launchAdditionsFrom ? { launchAdditionsFrom: opts.launchAdditionsFrom } : {}),
        edges: op.edges,
        recordCreated: opts?.recordCreated,
        ...(opts?.onSessionRegistered ? { onSessionRegistered: opts.onSessionRegistered } : {}),
      });
      return { kind: "add_member", supported: true, outcome };
    }
    case "reconcile_session": {
      if (!deps.claimService) {
        return {
          kind: "reconcile_session",
          supported: true,
          outcome: { ok: false, code: "reconcile_error", message: "Claim service unavailable; cannot reconcile." },
        };
      }
      const outcome = await deps.claimService.reconcileSession({
        sessionName: op.sessionName,
        rigId: op.rigId,
        logicalId: op.logicalId,
        repairMissingPane: op.repairMissingPane,
        repairLaunchOwnership: op.repairLaunchOwnership,
      });
      return { kind: "reconcile_session", supported: true, outcome };
    }
    case "add_edge":
    case "remove_edge": {
      if (!deps.rigRepo) {
        return { kind: op.kind, supported: true, outcome: { ok: false, code: "unavailable", message: "Rig repository unavailable; cannot change edges." } };
      }
      const outcome = op.kind === "add_edge"
        ? addRigEdge(deps.rigRepo, { rigId, from: op.from, to: op.to, kind: op.edgeKind, plan: op.plan })
        : removeRigEdge(deps.rigRepo, { rigId, edgeId: op.edgeId, plan: op.plan });
      return { kind: op.kind, supported: true, outcome };
    }
    case "remove_member":
    case "move_member":
    case "fork_member":
    case "change_runtime":
      return { kind: op.kind, detected: true, supported: false, reason: DEFERRED_OP_REASON };
    default: {
      const _exhaustive: never = op;
      throw new Error(`Unknown topology op kind: ${(_exhaustive as TopologyOp).kind}`);
    }
  }
}
