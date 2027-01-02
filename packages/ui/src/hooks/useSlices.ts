// Slice Story View v0 — UI hooks for the list + detail endpoints.
//
// Wraps GET /api/slices?filter=... and GET /api/slices/:name. Both
// queries surface the daemon's "slices_root_not_configured" 503 path
// as a structured error object so the UI can render a setup hint
// instead of the raw 503.

import { useMemo } from "react";
import { keepPreviousData, useQueries, useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { withHostParam } from "../lib/host-param.js";
import { useSelectedHostId } from "./useHosts.js";

export type SliceStatus = "active" | "done" | "closed" | "blocked" | "draft";
export type SliceFilter = "all" | "active" | "done" | "closed" | "blocked";

export interface ProofReadiness { state: string; revision: string; configured?: boolean; historicalStatus?: string | null; slices?: Array<{ readiness: { configured: boolean } }> }

export interface SliceListEntry {
  readiness?: ProofReadiness;
  name: string;
  missionId: string | null;
  displayName: string;
  railItem: string | null;
  status: SliceStatus;
  rawStatus: string | null;
  /** OPR.0.3.2.17 — short description from slice frontmatter
   *  (description/summary fallback). Used by the storytelling adapter
   *  as ConceptCard.oneLiner for `rawStatus === "candidate"` slices.
   *  null when absent. */
  description?: string | null;
  qitemCount: number;
  hasProofPacket: boolean;
  lastActivityAt: string | null;
  /** PL-007: absolute filesystem path of the slice folder, used by the UI
   *  to resolve workspace kind against the rig's RigSpec.workspace block. */
  slicePath?: string;
}

export interface SliceListResponse {
  slices: SliceListEntry[];
  totalCount: number;
  filter: SliceFilter;
  /** VM-005 (release-0.4.7): additive authored mission-status sidecar —
   *  keyed by missionId (missions with at least one indexed slice), carrying
   *  the raw README frontmatter `status:` (null when absent). Chip surfaces
   *  feed it to reconcileMissionStatus so authored-wins precedence holds
   *  without a second round-trip. Optional: older daemons omit it. */
  missions?: Record<string, { authoredStatus: string | null; readiness?: ProofReadiness }>;
  // Workflows in Spec Library v0 — present only when boundToWorkflow filter applied.
  boundToWorkflow?: {
    specName: string;
    specVersion: string;
    matched: number;
    total: number;
  };
}

export interface SlicesUnavailable {
  unavailable: true;
  error: string;
  hint?: string;
}

export interface BoundToWorkflowFilter {
  specName: string;
  specVersion: string;
}

async function fetchSlicesList(
  filter: SliceFilter,
  boundToWorkflow: BoundToWorkflowFilter | null,
  hostId: string,
): Promise<SliceListResponse | SlicesUnavailable> {
  // Explorer auto-show needs a daemon-side cache bypass as well as a
  // React Query refetch. Otherwise a focus refetch can still receive the
  // indexer's stale in-memory listing immediately after a slice folder is
  // created.
  const params = new URLSearchParams({ filter, refresh: "1" });
  if (boundToWorkflow) {
    params.set("boundToWorkflow", `${boundToWorkflow.specName}:${boundToWorkflow.specVersion}`);
  }
  // OPR.0.4.6.MH2 FR-2 — selected-host envelope; origin shape verbatim;
  // local path unchanged (withHostParam is identity for local).
  const res = await fetch(withHostParam(`/api/slices?${params.toString()}`, hostId), { signal: AbortSignal.timeout(5_000) });
  if (res.status === 503) {
    const body = (await res.json().catch(() => ({}))) as Partial<SlicesUnavailable> & { error?: string; hint?: string };
    return {
      unavailable: true,
      error: body.error ?? "slices_indexer_unavailable",
      hint: body.hint,
    };
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as SliceListResponse;
}

export function useSlices(filter: SliceFilter, boundToWorkflow: BoundToWorkflowFilter | null = null) {
  const hostId = useSelectedHostId();
  return useQuery({
    queryKey: [
      "slices",
      "list",
      filter,
      boundToWorkflow ? `${boundToWorkflow.specName}:${boundToWorkflow.specVersion}` : "all",
      hostId,
    ],
    queryFn: () => fetchSlicesList(filter, boundToWorkflow, hostId),
    staleTime: 30_000,
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
    // V0.3.1 slice 17 walk-item 8 (Explorer auto-show): refetch on
    // window focus so an operator who switches away to `mkdir slices/...`
    // and comes back sees the new folder without manually clicking
    // refresh.
    //
    // Forward-fix #2 (2026-05-11 velocity-qa VM verify CONCERNING):
    // the value MUST be 'always' instead of plain `true`. With this
    // query's local staleTime: 30_000 (30 seconds), plain `true` gates
    // the refetch on the staleness predicate — short refocus tests
    // within the stale window observed no refetch. The 'always'
    // variant ignores staleness and refetches on every focus, which
    // is the actual intent: see new folders the operator JUST created.
    refetchOnWindowFocus: "always",
  });
}

// V0.3.1 slice 17 founder-walk-workspace-state-correctness — walk item 8 (Explorer auto-show). Mutation hook for the Explorer header's
// manual refresh button: POSTs to /api/slices/refresh to drop the
// daemon-side indexer cache, then invalidates the react-query slices
// + files caches so the next render hits the fresh data.
export function useRefreshSlices() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/slices/refresh", { method: "POST" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as { ok: boolean };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["slices"] });
      queryClient.invalidateQueries({ queryKey: ["files"] });
    },
  });
}

// --- per-slice detail ---

export interface StoryEvent {
  ts: string;
  /** Spec-defined step.id when bound to a workflow_instance + the
   *  event's qitem maps to a step trail; null when untagged (no
   *  binding, no trail mapping, or non-qitem event). v1 removed the v0
   *  hardcoded legacy phase enum. */
  phase: string | null;
  kind: string;
  actorSession: string | null;
  qitemId: string | null;
  summary: string;
  detail: Record<string, unknown> | null;
}

export interface PhaseDefinition {
  id: string;
  label: string;
  role: string;
}

export interface CurrentStepPayload {
  stepId: string;
  role: string;
  objective: string | null;
  allowedExits: string[];
  allowedNextSteps: Array<{ stepId: string; role: string; reason: "next_hop" }>;
  hopCount: number;
  instanceStatus: string;
}

export interface SpecGraphNode {
  stepId: string;
  label: string;
  role: string;
  preferredTarget: string | null;
  isEntry: boolean;
  isCurrent: boolean;
  isTerminal: boolean;
}

export interface SpecGraphEdge {
  fromStepId: string;
  toStepId: string;
  routingType: "direct";
  isLoopBack: boolean;
}

export interface SpecGraphPayload {
  specName: string;
  specVersion: string;
  nodes: SpecGraphNode[];
  edges: SpecGraphEdge[];
}

export interface WorkflowBindingPayload {
  instanceId: string;
  workflowName: string;
  workflowVersion: string;
  status: string;
  currentStepId: string | null;
  currentFrontier: string[];
  hopCount: number;
  createdAt: string;
  completedAt: string | null;
  additionalInstanceIds: string[];
}

export interface AcceptanceItem {
  text: string;
  done: boolean;
  source: { file: string; line: number };
}

export interface DecisionRow {
  actionId: string;
  ts: string;
  actor: string;
  verb: string;
  qitemId: string;
  reason: string | null;
  beforeState: string | null;
  afterState: string | null;
}

export interface DocsTreeEntry {
  name: string;
  type: "file" | "dir";
  size: number | null;
  mtime: string | null;
  relPath: string;
}

export interface ProofPacketRendered {
  dirName: string;
  primaryMarkdown: { relPath: string; content: string } | null;
  additionalMarkdown: Array<{ relPath: string; content: string }>;
  screenshots: string[];
  videos: string[];
  traces: string[];
  passFailBadge: "pass" | "fail" | "partial" | "unknown";
}

export interface TopologyRigEntry {
  rigId: string;
  rigName: string;
  sessionNames: string[];
}

export interface SliceDetail {
  readiness?: ProofReadiness;
  name: string;
  missionId: string | null;
  slicePath: string;
  displayName: string;
  railItem: string | null;
  status: string;
  rawStatus: string | null;
  qitemIds: string[];
  commitRefs: string[];
  lastActivityAt: string | null;
  /** v1: bound workflow_instance metadata; null when no instance touches
   *  any of this slice's qitems (UI falls back to v0 behavior). */
  workflowBinding: WorkflowBindingPayload | null;
  story: {
    events: StoryEvent[];
    /** v1: spec-declared phase definitions; null when no instance bound. */
    phaseDefinitions: PhaseDefinition[] | null;
  };
  acceptance: {
    totalItems: number;
    doneItems: number;
    percentage: number;
    items: AcceptanceItem[];
    closureCallout: string | null;
    /** v1: bound instance's current step + allowed next steps; null
     *  when no instance bound. */
    currentStep: CurrentStepPayload | null;
  };
  decisions: { rows: DecisionRow[] };
  docs: { tree: DocsTreeEntry[] };
  tests: { proofPackets: ProofPacketRendered[]; aggregate: { passCount: number; failCount: number } };
  topology: {
    affectedRigs: TopologyRigEntry[];
    totalSeats: number;
    /** v1: spec graph (nodes + edges) derived from the bound instance's
     *  workflow_spec; null when unbound (UI falls back to per-rig
     *  session listing). */
    specGraph: SpecGraphPayload | null;
  };
}

async function fetchSliceDetail(name: string, hostId: string): Promise<SliceDetail> {
  // OPR.0.4.6.MH2 FR-2 — selected-host envelope; origin shape verbatim.
  const res = await fetch(withHostParam(`/api/slices/${encodeURIComponent(name)}`, hostId), { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as SliceDetail;
}

export function useSliceDetail(name: string | null) {
  const hostId = useSelectedHostId();
  return useQuery({
    queryKey: ["slices", "detail", name, hostId],
    queryFn: () => fetchSliceDetail(name!, hostId),
    enabled: !!name,
    staleTime: 30_000,
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });
}

export interface SliceDetailsMapResult {
  itemsByName: Map<string, SliceDetail>;
  isFetching: boolean;
  missingNames: string[];
}

export function useSliceDetails(names: string[]): SliceDetailsMapResult {
  const hostId = useSelectedHostId();
  const uniqueNames = useMemo(
    () => Array.from(new Set(names.filter((name) => name.length > 0))).sort(),
    [names],
  );
  const queries = useQueries({
    queries: uniqueNames.map((name) => ({
      queryKey: ["slices", "detail", name, hostId],
      queryFn: () => fetchSliceDetail(name, hostId),
      staleTime: 30_000,
      refetchInterval: 30_000,
    })),
  });

  return useMemo(() => {
    const itemsByName = new Map<string, SliceDetail>();
    const missingNames: string[] = [];
    uniqueNames.forEach((name, idx) => {
      const item = queries[idx]?.data;
      if (item) {
        itemsByName.set(name, item);
      } else if (queries[idx]?.isError) {
        missingNames.push(name);
      }
    });
    return {
      itemsByName,
      isFetching: queries.some((query) => query.isFetching),
      missingNames,
    };
  }, [queries, uniqueNames]);
}

// --- doc body fetcher (Docs tab; lazy on click) ---

export interface SliceDocResponse {
  relPath: string;
  content: string;
}

/** A document path as URL path segments: each segment percent-encoded, so "?", "#" and "%" stay part of the name. */
function encodeDocPath(relPath: string): string {
  return relPath.split("/").map(encodeURIComponent).join("/");
}

async function fetchSliceDoc(name: string, relPath: string, hostId: string): Promise<SliceDocResponse> {
  // OPR.0.4.6.MH2 FR-2 — selected-host envelope; origin shape verbatim.
  const res = await fetch(withHostParam(`/api/slices/${encodeURIComponent(name)}/doc/${encodeDocPath(relPath)}`, hostId));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as SliceDocResponse;
}

export function useSliceDoc(name: string | null, relPath: string | null) {
  const hostId = useSelectedHostId();
  return useQuery({
    queryKey: ["slices", "doc", name, relPath, hostId],
    queryFn: () => fetchSliceDoc(name!, relPath!, hostId),
    enabled: !!name && !!relPath,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}

export function proofAssetUrl(sliceName: string, relPath: string): string {
  return `/api/slices/${encodeURIComponent(sliceName)}/proof-asset/${encodeDocPath(relPath)}`;
}

export interface QueueItemDetail {
  /** Structured questions already included in the queue API response. */
  humanQuestions?: unknown[] | null;
  /** Recorded answers keyed by question id, served by /api/queue/:id and /api/queue/list. */
  humanAnswers?: Record<string, unknown> | null;
  /** Revision token for expectedRevision on decision writes, served by /api/queue/:id. */
  decisionRevision?: string | null;
  /** Terminal transition metadata served by /api/queue/:id when the row is closed. */
  closingTransition?: {
    actorSession?: string | null;
    closureReason?: string | null;
    closureTarget?: string | null;
    state?: string | null;
    reason?: string | null;
    toState?: string | null;
    ts?: string | null;
    transitionNote?: string | null;
  } | null;
  qitemId: string;
  tsCreated: string;
  tsUpdated: string;
  sourceSession: string;
  destinationSession: string;
  state: string;
  priority: string;
  tier: string | null;
  tags: string[] | null;
  body: string;
  // OPR.0.4.1.18 — optional human-readable summary served by /api/queue/:id
  // (daemon QueueItem.summary); null for pre-18 qitems. The Story consumer
  // degrades on null; body stays the source of truth.
  summary: string | null;
  closureReason?: string | null;
  closureTarget?: string | null;
  handedOffTo?: string | null;
  handedOffFrom?: string | null;
  // OPR.0.4.1.19 — lineage already serialized by /api/queue/:id (queue-repository
  // row->QueueItem); surfaced here for the Story-tab DAG reconstruction. The tail
  // of chainOfRecord is the direct parent qitem-id; handedOffFrom == that tail on
  // handoff-created items.
  chainOfRecord?: string[] | null;
  blockedOn?: string | null;
  // OPR.0.4.1.19 — the remaining /api/queue/:id QueueItem fields, surfaced for the
  // Tier-3 drawer source-of-truth view (all already in the payload; type-only).
  claimedAt?: string | null;
  expiresAt?: string | null;
  closureRequiredAt?: string | null;
  lastNudgeAttempt?: string | null;
  lastNudgeResult?: string | null;
  lastHeartbeat?: string | null;
  resolution?: string | null;
  targetRepo?: string | null;
}

export interface QueueItemMapResult {
  itemsById: Map<string, QueueItemDetail>;
  isFetching: boolean;
  missingIds: string[];
}

async function fetchQueueItem(qitemId: string): Promise<QueueItemDetail | null> {
  const res = await fetch(`/api/queue/${encodeURIComponent(qitemId)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as QueueItemDetail;
}

export function useQueueItemMap(qitemIds: string[]): QueueItemMapResult {
  const uniqueIds = useMemo(
    () => Array.from(new Set(qitemIds.filter((id) => id.length > 0))).sort(),
    [qitemIds],
  );
  const queries = useQueries({
    queries: uniqueIds.map((qitemId) => ({
      queryKey: ["queue", "item", qitemId],
      queryFn: () => fetchQueueItem(qitemId),
      staleTime: 30_000,
    })),
  });

  return useMemo(() => {
    const itemsById = new Map<string, QueueItemDetail>();
    const missingIds: string[] = [];
    uniqueIds.forEach((qitemId, idx) => {
      const item = queries[idx]?.data;
      if (item) {
        itemsById.set(qitemId, item);
      } else if (queries[idx]?.status === "success") {
        missingIds.push(qitemId);
      }
    });
    return {
      itemsById,
      isFetching: queries.some((query) => query.isFetching),
      missingIds,
    };
  }, [queries, uniqueIds]);
}
