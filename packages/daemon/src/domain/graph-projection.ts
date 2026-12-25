import type { RigWithRelations, Session, Binding, Pod, AgentActivity, SeatIdentityVerdict, NodeInventoryEntry, ConfiguredContextBudget } from "./types.js";
import { identityVerdictDownranksRunning } from "./types.js";

export interface RigGraphInput extends RigWithRelations {
  sessions: Session[];
  pods?: Pod[];
}

export interface CurrentQitemSummary {
  qitemId: string;
  bodyExcerpt: string;
  tier: string | null;
}

interface RFNodeData {
  logicalId: string;
  podLabel?: string | null;
  podNamespace?: string | null;
  rigId: string;
  role: string | null;
  runtime: string | null;
  model: string | null;
  advisor?: string | null;
  status: string | null;
  binding: Binding | null;
  nodeKind: "agent" | "infrastructure";
  startupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  canonicalSessionName: string | null;
  podId: string | null;
  restoreOutcome: string;
  // OPR.0.4.3.06 — challenge-verified orientation, distinct from startupStatus.
  oriented: string;
  resumeToken?: string | null;
  resolvedSpecName: string | null;
  profile: string | null;
  edgeCount: number;
  contextUsedPercentage: number | null;
  contextConfiguredBudget?: ConfiguredContextBudget | null;
  contextCompactionUsedPercentage?: number | null;
  contextFresh: boolean;
  contextAvailability: string;
  contextTotalInputTokens: number | null;
  contextTotalOutputTokens: number | null;
  needsAttention?: boolean;
  agentActivity?: AgentActivity | null;
  /** The served oracle state: its display and needs-input count decide the graph's glyph. Null when it has no answer. */
  activityState?: NodeInventoryEntry["activityState"];
  currentQitems?: CurrentQitemSummary[];
  terminalActive?: boolean | null;
  hasAssignedWork?: boolean;
  assignedWorkCount?: number;
  pendingWorkCount?: number;
  inProgressWorkCount?: number;
  blockedWorkCount?: number;
  /** OPR.0.4.3.19 — liveness identity verdict threaded through so the graph
   *  surfaces the same non-green mismatch/missing evidence as node inventory. */
  identityVerdict?: SeatIdentityVerdict | null;
  heldReason?: string | null;
  /** Effective status, same meaning as `sessionStatus` in /nodes; `status` stays the stored session row value. */
  sessionStatus?: string | null;
  /** Same meaning as `intentionallyStopped` in /nodes. */
  intentionallyStopped?: boolean;
}

interface RFNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  data: RFNodeData;
  parentId?: string;
}

interface RFEdge {
  id: string;
  source: string;
  target: string;
  label: string;
}

export interface ReactFlowGraph {
  nodes: RFNode[];
  edges: RFEdge[];
}

const VERTICAL_SPACING = 200;

export interface InventoryOverlay {
  logicalId: string;
  startupStatus: "pending" | "ready" | "attention_required" | "failed" | null;
  canonicalSessionName: string | null;
  restoreOutcome: string;
  oriented?: string;
  contextUsedPercentage?: number | null;
  contextConfiguredBudget?: ConfiguredContextBudget | null;
  contextCompactionUsedPercentage?: number | null;
  contextFresh?: boolean;
  contextAvailability?: string;
  contextTotalInputTokens?: number | null;
  contextTotalOutputTokens?: number | null;
  needsAttention?: boolean;
  agentActivity?: AgentActivity | null;
  /** The served oracle state: its display and needs-input count decide the graph's glyph. Null when it has no answer. */
  activityState?: NodeInventoryEntry["activityState"];
  currentQitems?: CurrentQitemSummary[];
  terminalActive?: boolean | null;
  hasAssignedWork?: boolean;
  assignedWorkCount?: number;
  pendingWorkCount?: number;
  inProgressWorkCount?: number;
  blockedWorkCount?: number;
  identityVerdict?: SeatIdentityVerdict | null;
  heldReason?: string | null;
  sessionStatus?: string | null;
  intentionallyStopped?: boolean;
}

export function projectRigToGraph(input: RigGraphInput, inventoryOverlay?: InventoryOverlay[]): ReactFlowGraph {
  const { nodes: rigNodes, edges: rigEdges, sessions, pods = [] } = input;
  const overlayMap = new Map((inventoryOverlay ?? []).map((o) => [o.logicalId, o]));
  const podLabelById = new Map(pods.map((pod) => [pod.id, pod.label]));
  const podNamespaceById = new Map(pods.map((pod) => [pod.id, pod.namespace]));

  // Collect unique pods for group nodes
  const podNodes = new Map<string, string[]>(); // podId → node IDs

  const nodes: RFNode[] = rigNodes.map((node, index) => {
    // Find latest session for this node by ULID ordering (max session.id)
    const nodeSessions = sessions.filter((s) => s.nodeId === node.id);
    const latestSession = nodeSessions.length > 0
      ? nodeSessions.reduce((latest, s) => s.id > latest.id ? s : latest)
      : null;

    const overlay = overlayMap.get(node.logicalId);
    // OPR.0.4.3.19 forward-fix — a down-ranking identity verdict
    // (mismatch/pane_missing) makes the graph node's effective startup status
    // `attention_required`, so every UI surface that already treats
    // startupStatus==="attention_required" as non-green (the activity ring via
    // getBaselineActivityState, the ATTN badge) renders non-green WITHOUT a new
    // vocabulary. `getBaselineActivityState` checks attention_required BEFORE
    // terminalActive, so an orphan's tmux output can no longer paint the ring
    // active. The raw `status` stays the honest session-row value; the dot
    // (getActivityStateWithSource, which ignores startupStatus) is gated
    // separately in the UI via `identityVerdict`.
    const identityDownranked = identityVerdictDownranksRunning(overlay?.identityVerdict?.verdict);
    const effectiveStartupStatus: RFNodeData["startupStatus"] = latestSession?.status === "running"
      ? (identityDownranked
        ? "attention_required"
        : (overlay?.startupStatus ?? (latestSession.startupStatus as RFNodeData["startupStatus"]) ?? null))
      : null;

    // Track pods
    if (node.podId) {
      if (!podNodes.has(node.podId)) podNodes.set(node.podId, []);
      podNodes.get(node.podId)!.push(node.id);
    }

    return {
      id: node.id,
      type: "rigNode",
      position: { x: 0, y: index * VERTICAL_SPACING },
      parentId: node.podId ? `pod-${node.podId}` : undefined,
      data: {
        logicalId: node.logicalId,
        podLabel: node.podId ? (podLabelById.get(node.podId) ?? null) : null,
        podNamespace: node.podId ? (podNamespaceById.get(node.podId) ?? null) : null,
        rigId: node.rigId,
        role: node.role,
        runtime: node.runtime,
        model: node.model,
        effort: node.effort ?? null,
        advisor: node.advisor ?? null,
        status: latestSession ? latestSession.status : null,
        binding: node.binding,
        nodeKind: node.runtime === "terminal" ? "infrastructure" : "agent",
        startupStatus: effectiveStartupStatus,
        canonicalSessionName: overlay?.canonicalSessionName ?? latestSession?.sessionName ?? null,
        podId: node.podId ?? null,
        restoreOutcome: overlay?.restoreOutcome ?? "n-a",
        oriented: overlay?.oriented ?? "n-a",
        resumeToken: latestSession?.resumeToken ?? null,
        resolvedSpecName: node.resolvedSpecName ?? null,
        profile: node.profile ?? null,
        edgeCount: rigEdges.filter((e) => e.sourceId === node.id || e.targetId === node.id).length,
        contextUsedPercentage: overlay?.contextUsedPercentage ?? null,
        contextConfiguredBudget: overlay?.contextConfiguredBudget ?? null,
        contextCompactionUsedPercentage: overlay?.contextCompactionUsedPercentage ?? null,
        contextFresh: overlay?.contextFresh ?? false,
        contextAvailability: overlay?.contextAvailability ?? "unknown",
        contextTotalInputTokens: overlay?.contextTotalInputTokens ?? null,
        contextTotalOutputTokens: overlay?.contextTotalOutputTokens ?? null,
        needsAttention: overlay?.needsAttention,
        agentActivity: overlay?.agentActivity ?? null,
        activityState: overlay?.activityState ?? null,
        currentQitems: overlay?.currentQitems ?? [],
        terminalActive: overlay?.terminalActive,
        hasAssignedWork: overlay?.hasAssignedWork ?? false,
        assignedWorkCount: overlay?.assignedWorkCount ?? 0,
        pendingWorkCount: overlay?.pendingWorkCount ?? 0,
        inProgressWorkCount: overlay?.inProgressWorkCount ?? 0,
        blockedWorkCount: overlay?.blockedWorkCount ?? 0,
        identityVerdict: overlay?.identityVerdict ?? null,
        heldReason: overlay?.heldReason ?? null,
        sessionStatus: overlay?.sessionStatus ?? null,
        intentionallyStopped: overlay?.intentionallyStopped ?? false,
      },
    };
  });

  // Create pod group nodes
  const groupNodes: RFNode[] = [];
  for (const [podId] of podNodes) {
    groupNodes.push({
      id: `pod-${podId}`,
      type: "podGroup",
      position: { x: 0, y: 0 },
      data: {
        logicalId: podNamespaceById.get(podId) ?? podId,
        podLabel: podLabelById.get(podId) ?? podId,
        podNamespace: podNamespaceById.get(podId) ?? podId,
        rigId: input.rig.id,
        role: null,
        runtime: null,
        model: null,
        status: null,
        binding: null,
        nodeKind: "agent",
        startupStatus: null,
        canonicalSessionName: null,
        podId,
        restoreOutcome: "n-a",
        oriented: "n-a",
        resumeToken: null,
        resolvedSpecName: null,
        profile: null,
        edgeCount: 0,
        contextUsedPercentage: null,
        contextFresh: false,
        contextAvailability: "unknown",
        contextTotalInputTokens: null,
        contextTotalOutputTokens: null,
        agentActivity: null,
        currentQitems: [],
        terminalActive: null,
        hasAssignedWork: false,
        assignedWorkCount: 0,
        pendingWorkCount: 0,
        inProgressWorkCount: 0,
        blockedWorkCount: 0,
        identityVerdict: null,
        heldReason: null,
      },
    });
  }

  // Deferred cross-rig addresses are not nodes in this rig-local graph.
  const edges: RFEdge[] = rigEdges.filter(edge => !edge.targetRef).map((edge) => ({
    id: edge.id,
    source: edge.sourceId,
    target: edge.targetId,
    label: edge.kind,
  }));

  return { nodes: [...groupNodes, ...nodes], edges };
}
