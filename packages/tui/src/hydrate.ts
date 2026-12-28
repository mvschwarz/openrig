import { composeHumanUpdates, type DeliveredHumanUpdates } from "./attention/attention-model.js";
import { readTerminals } from "./terminals/terminal-model.js";
import { fileTargetForPath } from "./reading.js";
// Snapshot hydrator: maps the §4.A daemon reads (via DaemonClient, the one
// HTTP module) into FleetSnapshot for the renderer. Mapping discipline
// (PIN 2/PIN 3, planner Phase-2 reminders):
//   - STATUS and Needs-You content are carried VERBATIM from the served
//     projections — no synthesis, no staleness "improvement", no client-side
//     thresholds. The idle-with-work threshold reaches us already serialized
//     inside the served evidence/threshold strings, so this module needs no
//     threshold constant at all (nothing is recomputed — the honest form of
//     "don't re-hardcode IDLE_WITH_WORK_THRESHOLD_MIN").
//   - The two `stuck` legs (idle-with-work vs too-long-in-state) stay distinct
//     by construction: identity/summary/evidence/threshold render verbatim.
//   - host/rig-down composes BESIDE the items (hostsDown), never into them.
//   - A failed read leaves its portion honest-empty and records a NAMED error.
import { emptySnapshot } from "./state.js";
import type { ConfigRead } from "./config/config-model.js";
import type { PairRequestsRead } from "./config/pairing.js";
import type { ConnectionsRead, ControlPlaneRead, SlackManifestRead } from "./connections/connections-model.js";
import type { UsageRead } from "./usage/usage-model.js";
import { DaemonClient } from "./daemon-client.js";
import { parse as parseYaml } from "yaml";
import type { AgentRow, FleetSnapshot, HealthCoverage, HealthRecord, HostNode, NeedsItem, PodNode, QueueRead, RecentTransitionSnap, SeatActivitySummary, SeatEffortRead, SliceDetailSnap, SpecEntry, ViewState } from "./types.js";
import { isHumanSeatSession } from "./pulse/pulse-model.js";
import { PULL_RECEIVER_NAVIGATION_PREFIX, sanitizeHostDisplayName } from "./topology/host-label.js";
import { connectedAssistantsOf } from "./connected-assistants.js";

// Narrow read-shapes: just the served fields this module consumes (names match
// the daemon's serialized output — see the Phase-2 endpoint-shape survey).
interface RigSummaryRead {
  id: string;
  name: string;
  lifecycleState?: string;
  hasLiveAgents?: boolean | null;
}
interface RigStatusRead {
  status?: string;
  warnings?: string[];
  seatsTotal?: number;
  seatsRunning?: number;
  seatsAttached?: number;
  /** The restore plan's forecast per seat, as rig-status composes it. */
  perSeat?: Array<{ logicalId?: string; intendedAction?: string; reason?: string }>;
}

/** #3395: a seat restore keeps down (a drained pool agent, or a seat stopped before its first start) reads as kept down
 *  with the plan's reason, instead of an unknown or needs-you state. A seat that runs keeps its own state. */
function markKeptDown(pods: PodNode[], perSeat: RigStatusRead["perSeat"]): void {
  const kept = new Map<string, string>();
  for (const seat of Array.isArray(perSeat) ? perSeat : []) {
    if (seat?.intendedAction === "kept-down" && typeof seat.logicalId === "string" && typeof seat.reason === "string") kept.set(seat.logicalId, seat.reason);
  }
  for (const agent of pods.flatMap((pod) => pod.agents)) {
    const reason = kept.get(agent.name);
    if (reason && !agent.live) Object.assign(agent, { status: "kept-down", keptDown: reason });
  }
}
interface InstanceHealthRead extends ControlPlaneRead {
  selfHostId?: string | null;
}
interface HealthProjectionRead {
  schema: "openrig.health-list/v0alpha1";
  evaluatedAt: string | null;
  total: number;
  limit: number;
  truncated: boolean;
  records: HealthRecord[];
  coverage?: HealthCoverage[];
}
interface NodeInventoryRead {
  needsAttention?: boolean;
  arbitratedNeedsInput?: boolean | null;
  needsInputEvidence?: { rung: string; observedAt: string } | null;

  nodeId?: string;
  logicalId: string;
  podNamespace?: string | null;
  nodeKind: "agent" | "infrastructure";
  runtime: string | null;
  configuredAccount?: string | null;
  model?: string | null;
  /** Configured launch effort and its provenance, served by the node inventory. */
  effort?: string | null;
  effortSource?: "seat_choice" | "authored" | "runtime_default" | null;
  lifecycleState: string;
  sessionStatus?: string | null;
  /** The seat's binding: `external_cli` is a seat joined with `rig attach`, run by an outside program. */
  attachmentType?: string | null;
  startupStatus?: string | null;
  conversationUnverified?: { since: string; detail: string } | null;
  terminalActive?: boolean | null;
  /** arch 3a947fb1: raw window_activity ISO (owner idle-age is derived at the
   * renderer). Absent/null when the seat has no observation. */
  lastActivityAt?: string | null;
  agentActivity?: {
    state?: string;
    reason?: string | null;
    evidenceSource?: string | null;
    eventAt?: string | null;
  } | null;
  /** S19 — the served taxonomy state; display comes from the daemon's one bridge. */
  activityState?: {
    activity?: string | null;
    display?: string;
    needsInput?: { count?: number; reason?: string | null } | null;
    decidedBy?: string | null;
    usageLimit?: { rung?: string; observedAt?: string; resetsAt?: string | null } | null;
  } | null;
  identityVerdict?: { verdict?: string; reason?: string | null } | null;
  /** Present only on a community harness's seat. */
  communityHarness?: { harness: string } | null;
  canonicalSessionName: string | null;
  tmuxAttachCommand?: string | null;
  cwd?: string | null;
  resolvedSpecName: string | null;
  profile?: string | null;
  resolvedSpecVersion?: string | null;
  resolvedSpecHash?: string | null;
  contextUsage?: {
    availability: "known" | "unknown";
    usedPercentage: number | null;
    contextWindowSize: number | null;
    totalInputTokens: number | null;
    totalOutputTokens: number | null;
  };
  hasAssignedWork?: boolean;
  assignedWorkCount?: number;
  pendingWorkCount?: number;
  inProgressWorkCount?: number;
  blockedWorkCount?: number;
}
interface SpecLibraryRead {
  id: string;
  kind: "rig" | "agent" | "workflow";
  name: string;
  version?: string;
  sourcePath?: string;
  resolvedSourcePath?: string | null;
  sourceType?: "builtin" | "user_file";
  relativePath?: string;
  updatedAt?: string;
  /** workflow entries only (served on the list read) */
  rolesCount?: number;
  stepsCount?: number;
  status?: string;
}
interface AgentSpecReviewRead {
  sourceState?: "draft" | "file_preview" | "library_item";
  kind: "agent";
  description?: string;
  profiles?: Array<{ name: string }>;
  resources?: { skills?: string[]; guidance?: string[]; plugins?: string[]; subagents?: string[] };
  startup?: { files?: Array<{ path: string; required: boolean }> };
  raw?: string;
}
interface RigSpecReviewRead {
  sourceState?: "draft" | "file_preview" | "library_item";
  kind: "rig";
  format?: "pod_aware" | "legacy";
  pods?: Array<{
    id: string;
    namespace?: string;
    label?: string;
    members: Array<{ id: string; agentRef: string; runtime: string; profile?: string }>;
    edges: Array<{ from: string; to: string; kind: string }>;
  }>;
  nodes?: Array<{ id: string; runtime: string; role?: string; model?: string }>;
  edges?: Array<{ from: string; to: string; kind: string }>;
  graph?: {
    nodes: Array<{ id: string; label: string; pod?: string; runtime: string; kind: "agent" | "infrastructure" }>;
    edges: Array<{ source: string; target: string; kind: string }>;
  };
  raw?: string;
}
type SpecLibraryReviewRead = AgentSpecReviewRead | RigSpecReviewRead;
interface RigSpecJsonRead {
  name?: string;
  pods?: Array<{ members?: Array<{ agentRef?: string }> }>;
}
interface NeedsYouItemRead {
  hostId?: string;
  source: "agent" | "derived";
  identity: string;
  summary: string;
  leg: string;
  where: string;
  destinationSession: string | null;
  derived: { kind: string; evidence: string; threshold: string } | null;
  qitemId: string | null;
  evidenceRef: string | null;
  unblocks: string | null;
}
interface ReviewFleetRead {
  needsYou?: { items?: NeedsYouItemRead[] };
  hosts?: Array<{ hostId: string; status: { status: string } }>;
  registryError?: string | null;
}
interface AttentionAggregateRead {
  hosts?: Array<{ hostId: string; status: string; error?: string }>;
}
/** The host registry: transport entries with status, and address-less pull receiver configuration. */
interface HostsRead {
  ownName?: unknown;
  hosts?: Array<{ id?: unknown; status?: unknown }>;
  pullReceivers?: Array<{ id?: unknown }>;
}
interface StreamItemRead {
  tsEmitted: string;
  sourceSession: string;
  body: string;
  streamSortKey: string;
}
// The served queue-item fields the PULSE joins consume (camelCase QueueItem,
// queue-repository.ts). Both reads return this shape; the TUI maps + presents.
interface QueueItemRead {
  sourceSession?: string | null;
  qitemId: string;
  state: string;
  destinationSession: string;
  blockedOn: string | null;
  handedOffTo: string | null;
  tier: string | null;
  tags: string[] | null;
  summary: string | null;
  body?: string;
  claimedAt: string | null;
  tsUpdated: string;
}

function toQueueRead(item: QueueItemRead): QueueRead {
  return {
    qitemId: item.qitemId,
    sourceSession: item.sourceSession,
    state: item.state,
    destinationSession: item.destinationSession,
    blockedOn: item.blockedOn,
    handedOffTo: item.handedOffTo,
    tier: item.tier,
    tags: item.tags,
    summary: item.summary,
    body: item.body ?? "",
    claimedAt: item.claimedAt,
    tsUpdated: item.tsUpdated,
  };
}

function fmtTokens(input: number | null, output: number | null): string | null {
  if (input == null && output == null) return null;
  const total = (input ?? 0) + (output ?? 0);
  return total >= 1000 ? `${Math.round(total / 1000)}k` : String(total);
}

function toAgentRow(node: NodeInventoryRead): AgentRow {
  const ctx = node.contextUsage;
  const known = ctx?.availability === "known";
  const sessionMissing = node.identityVerdict?.reason === "session_missing"
    || node.identityVerdict?.reason === "session_missing_tmux_unavailable";
  // As the daemon's lifecycle does (deriveNodeLifecycleState), a mismatched or missing pane down-ranks only a running
  // session: a detached seat keeps its last identity observation, and that seat is down, not in need of attention.
  const identityDownranked = node.sessionStatus === "running" && (node.identityVerdict?.verdict === "mismatch"
    || (node.identityVerdict?.verdict === "pane_missing" && !sessionMissing));
  return {
    needsAttention: node.needsAttention ?? null,
    arbitratedNeedsInput: node.arbitratedNeedsInput ?? null,
    needsInputEvidence: node.needsInputEvidence ?? null,
    conversationUnverified: node.conversationUnverified ?? null,
    nodeId: node.nodeId,
    name: node.logicalId,
    runtime: node.runtime ?? "unknown",
    configuredAccount: node.configuredAccount ?? null,
    model: node.model ?? null,
    effort: node.effort ?? null,
    effortSource: node.effortSource ?? null,
    spec: node.resolvedSpecName ?? "",
    profile: node.profile ?? null,
    specVersion: node.resolvedSpecVersion ?? null,
    specHash: node.resolvedSpecHash ?? null,
    // honest-unknown: no value in the projection → null → renders "—"
    context: known && ctx.usedPercentage != null ? Math.round(ctx.usedPercentage) : null,
    tokens: known ? fmtTokens(ctx.totalInputTokens, ctx.totalOutputTokens) : null,
    contextWindowSize: known ? ctx.contextWindowSize : null,
    totalInputTokens: known ? ctx.totalInputTokens : null,
    totalOutputTokens: known ? ctx.totalOutputTokens : null,
    hasAssignedWork: node.hasAssignedWork,
    assignedWorkCount: node.assignedWorkCount,
    pendingWorkCount: node.pendingWorkCount,
    inProgressWorkCount: node.inProgressWorkCount,
    blockedWorkCount: node.blockedWorkCount,
    activity: {
      activity: node.activityState?.activity ?? node.activityState?.display ?? node.agentActivity?.state ?? null,
      needsInput: node.activityState?.needsInput
        ? { count: node.activityState.needsInput.count ?? 0, reason: node.activityState.needsInput.reason ?? null }
        : null,
      decidedBy: node.activityState?.decidedBy ?? null,
      signalReason: node.agentActivity?.reason ?? null,
      signalState: node.agentActivity?.state ?? null,
      signalSource: node.agentActivity?.evidenceSource ?? null,
      eventAt: node.agentActivity?.eventAt ?? null,
    },
    // Mirror the maintained web projection: lifecycle truth drives actions,
    // while session/terminal activity drives the visible status label.
    status: sessionMissing && node.sessionStatus === "detached" && node.lifecycleState !== "attention_required"
      ? "detached"
      : node.startupStatus === "failed"
        ? "failed"
      : identityDownranked || (node.needsAttention == null
        && (node.lifecycleState === "attention_required" || node.startupStatus === "attention_required"))
        ? "attention_required"
      : node.needsAttention === true
        ? ((node.arbitratedNeedsInput ?? node.agentActivity?.state === "needs_input") ? "needs_input" : "attention_required")
      : node.needsAttention == null && (node.activityState?.display === "needs-input" || node.agentActivity?.state === "needs_input")
        ? "needs_input"
        : node.sessionStatus === "running" || node.sessionStatus === "ready"
          ? (node.activityState?.display === "working"
            ? "active"
            : node.activityState?.display === "idle"
              ? "idle"
              : node.activityState?.usageLimit
                ? "unknown"
              : (node.terminalActive === true || (node.terminalActive == null && node.agentActivity?.state === "running") ? "active"
                // The daemon's activity word decides when it's served (as in `rig ps`): it said unknown, so a quiet
                // screen stays unknown. A community harness gives no idle signal either. When no activityState is
                // served, the existing screen fallback remains.
                : node.communityHarness || node.activityState ? "unknown" : "idle"))
          : (node.sessionStatus ?? "unknown"),
    live: node.lifecycleState === "running",
    // A seat bound to an outside program (rig attach, an external CLI) isn't OpenRig's to start: its launch refuses a
    // bound seat, and whether that program runs is unknown, never stopped.
    canRun: node.attachmentType !== "external_cli"
      && node.lifecycleState !== "running"
      && node.sessionStatus !== "running"
      && node.sessionStatus !== "ready"
      && node.terminalActive !== true,
    session: node.canonicalSessionName,
    attach: node.tmuxAttachCommand ?? null,
    cwd: node.cwd ?? null,
    // S19 round-5: served terminalActive VERBATIM — the pane-output substrate
    // (tmux window_activity within the silence window); null = no signal
    paneActive: node.terminalActive ?? null,
  };
}

function groupPods(nodes: NodeInventoryRead[]): PodNode[] {
  const pods = new Map<string, AgentRow[]>();
  for (const node of nodes) {
    if (node.nodeKind !== "agent") continue;
    const pod = node.podNamespace ?? "(no pod)";
    const list = pods.get(pod) ?? [];
    list.push(toAgentRow(node));
    pods.set(pod, list);
  }
  return [...pods.entries()].map(([name, agents]) => ({ name, agents }));
}

// Rigs are listed as `rig ps` lists them: by name, compared as SQLite's `ORDER BY r.name` does (so uppercase before
// lowercase). The summary arrives in creation order and the sort is stable, so equal names keep that order, as in `rig ps`.
function byRigName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function toNeedsItem(item: NeedsYouItemRead): NeedsItem {
  // verbatim carry: served kind + summary/evidence; the target is the
  // session/where the daemon already names (identity prefix for derived rows)
  const target = item.source === "derived" ? (item.identity.split("|")[0] ?? item.where) : (item.destinationSession ?? item.where);
  const detail = item.derived ? `${item.summary} — ${item.derived.evidence}` : item.summary;
  return {
    source: item.source,
    kind: item.derived?.kind ?? item.leg,
    target,
    detail,
    qitemId: item.qitemId,
    evidenceRef: item.evidenceRef,
    unblocks: item.unblocks,
    ...(item.hostId ? { hostId: item.hostId } : {}),
  };
}

function resolveAgentRef(ref: string, agentSpecNames: Set<string>): string {
  if (agentSpecNames.has(ref)) return ref;
  const basename = ref.replace(/\/+$/, "").split("/").at(-1)?.replace(/\.(?:ya?ml|json)$/, "");
  return basename && agentSpecNames.has(basename) ? basename : ref;
}

function agentNamespace(relativePath?: string): string | undefined {
  if (!relativePath) return undefined;
  const parts = relativePath.replaceAll("\\", "/").split("/").filter(Boolean);
  const dirs = parts.slice(0, -1);
  const agentsAt = dirs.lastIndexOf("agents");
  const candidates = agentsAt >= 0 ? dirs.slice(agentsAt + 1) : dirs;
  if (parts.at(-1) === "agent.yaml" || parts.at(-1) === "agent.yml") candidates.pop();
  return candidates.length > 0 ? candidates.join("/") : undefined;
}

function agentSpecTruth(raw?: string): { runtime?: string; skills: string[] } {
  if (!raw) return { skills: [] };
  try {
    const spec = parseYaml(raw) as Record<string, unknown> | null;
    if (!spec || typeof spec !== "object") return { skills: [] };
    const defaults = spec["defaults"] as Record<string, unknown> | undefined;
    const profiles = spec["profiles"] as Record<string, unknown> | undefined;
    const profile = (profiles?.["default"] ?? Object.values(profiles ?? {})[0]) as Record<string, unknown> | undefined;
    const uses = profile?.["uses"] as Record<string, unknown> | undefined;
    const skills = Array.isArray(uses?.["skills"])
      ? uses["skills"].filter((skill): skill is string => typeof skill === "string")
      : [];
    return {
      ...(typeof defaults?.["runtime"] === "string" ? { runtime: defaults["runtime"] } : {}),
      skills,
    };
  } catch {
    return { skills: [] };
  }
}

/** Cross-cycle memo for spec-detail reviews, keyed by `${id}@${updatedAt}` —
 * avoids re-reading every spec every refresh; the key rolls when the library
 * entry's updatedAt changes. Owned by the caller (instance-scoped, no module state). */
export type SpecReviewCache = Map<string, SpecLibraryReviewRead>;
export type HydrateViewContext = Pick<ViewState, "project" | "section" | "viewTab" | "drill" | "file" | "externalUrl" | "terminalView" | "attentionOpen" | "attentionView" | "pendingDrill" | "fleetSelected">;

/** Last-resolved ui.topology_remote_seats per drilled remote host — see the
 *  gated read in the topology section; memory-only, reset by re-drilling. */
let remoteSeatsToggleMemo: { host: string; on: boolean } | null = null;

export async function hydrateSnapshot(
  client: DaemonClient,
  reviewCache?: SpecReviewCache,
  executionMission?: string | null,
  sliceDetailName?: string | null,
  currentRigName?: string | null,
  viewContext?: HydrateViewContext,
  options: { firstPaint?: boolean } = {},
): Promise<FleetSnapshot> {
  const readErrors: string[] = [];
  async function safe<T>(label: string, fn: () => Promise<unknown>): Promise<T | null> {
    try {
      return (await fn()) as T;
    } catch (err) {
      readErrors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  if (viewContext?.file) {
    const target = viewContext.file;
    const [result, roots] = await Promise.all([client.readFile(target), safe<Awaited<ReturnType<DaemonClient["fileRoots"]>>>("file-roots", () => client.fileRoots())]);
    if (!("error" in result) && !result.resolvedPath) {
      const canonical = fileTargetForPath(result.absolutePath, roots?.roots ?? []);
      if (canonical?.root === target.root) result.resolvedPath = canonical.path;
    }
    return { ...emptySnapshot(), fileRead: { target, result, readAt: new Date().toISOString() }, fileRoots: roots?.roots ?? [], readErrors, hydratedAt: new Date().toISOString() };
  }
  if (viewContext?.externalUrl) return { ...emptySnapshot(), hydratedAt: new Date().toISOString() };

  if (viewContext?.section === "needs") {
    const [attention, updates, roots] = await Promise.all([
      safe<NonNullable<FleetSnapshot["attentionRead"]>>("Feed", () => client.humanAttention(viewContext.attentionOpen, viewContext.attentionView ?? "default")),
      safe<DeliveredHumanUpdates>("delivered updates", () => client.humanUpdates(viewContext.attentionView ?? "default")),
      safe<Awaited<ReturnType<DaemonClient["fileRoots"]>>>("file-roots", () => client.fileRoots()),
    ]);
    const attentionRead = composeHumanUpdates(attention, updates, viewContext.attentionOpen);
    return { ...emptySnapshot(), attentionRead, fileRoots: roots?.roots ?? [], readErrors, hydratedAt: new Date().toISOString() };
  }

  if (viewContext?.section === "system") {
    const health = await safe<HealthProjectionRead>("health-findings", () => client.healthFindings());
    return { ...emptySnapshot(), ...(health ? { health: { ...health, availability: "loaded" as const } } : {}), readErrors, hydratedAt: new Date().toISOString() };
  }

  // Project reads never fall back to the daemon's default workspace or fleet queue.
  if (viewContext?.section === "scopes") {
    const projects = await safe<NonNullable<FleetSnapshot["projects"]>>("projects", () => client.projects());
    const selected = viewContext.project;
    const project = selected && projects?.projects.find(p => p.id === selected.id && p.root === selected.root);
    if (selected && (!project || project.error)) readErrors.push(`project ${selected.id}: ${project?.error ?? "selection changed or unavailable; choose the project again"}`);
    const readable = !!project && !project.error;
    const scopes = readable ? await safe<{ missions: FleetSnapshot["scopes"]; sources?: Record<string, string>; readErrors?: string[] }>("scopes", () => client.scopesDetailed(selected)) : null;
    const mission = scopes?.missions?.find(m => m.mission === executionMission);
    const slice = mission?.slices.find(s => s.dirName === sliceDetailName);
    const [execution, detail, roots] = await Promise.all([
      readable && executionMission && !mission?.error ? safe<{ rows: NonNullable<FleetSnapshot["execution"]>[] }>("execution", () => client.execution(executionMission, selected)) : null,
      readable && executionMission && sliceDetailName && !mission?.error && !slice?.error ? safe<SliceDetailSnap>("slice-detail", () => client.sliceDetail(sliceDetailName, executionMission, selected)) : null,
      safe<Awaited<ReturnType<DaemonClient["fileRoots"]>>>("file-roots", () => client.fileRoots()),
    ]);
    readErrors.push(...(scopes?.readErrors ?? []));
    return { ...emptySnapshot(), projects, projectRead: selected, projectSources: scopes?.sources, scopes: scopes?.missions ?? [], execution: execution?.rows[0] ?? null, executionMission, sliceDetail: detail, sliceDetailName, fileRoots: roots?.roots ?? [], readErrors, hydratedAt: new Date().toISOString() };
  }

  if (viewContext?.section === "terminals") {
    const terminals = await readTerminals(client, viewContext.terminalView);
    return { ...emptySnapshot(), terminals, hydratedAt: new Date().toISOString(), readErrors: terminals.error ? [terminals.error] : [] };
  }

  // FLEET PROJECTS (#3093): one GET of the daemon's view across registered hosts, plus — when a fleet slice is open —
  // that slice's detail from its ORIGIN host through the read-through. Both are bounded reads; the pane never writes.
  if (viewContext?.section === "fleet") {
    const sel = viewContext.fleetSelected;
    const [status, detail] = await Promise.all([
      client.fleetScopes(),
      sel ? client.fleetSliceDetail(sel.hostId, sel.mission, sel.slice) : null,
    ]);
    if (!("view" in status)) readErrors.push(`fleet projects: ${status.error}`);
    if (detail && "error" in detail) readErrors.push(`fleet slice detail (${sel!.hostId}): ${detail.error}`);
    return { ...emptySnapshot(), fleetScopes: { status }, fleetSliceDetail: detail, readErrors, hydratedAt: new Date().toISOString() };
  }

  // USAGE ACROSS HOSTS: one GET of the daemon's view across registered hosts, answered from memory there and on every
  // host. Never the refresh route.
  if (viewContext?.section === "usage-hosts") {
    const status = await client.usageAcrossHosts();
    if (!("view" in status)) readErrors.push(`usage across hosts: ${status.error}`);
    return { ...emptySnapshot(), usageHosts: { status }, readErrors, hydratedAt: new Date().toISOString() };
  }

  // COST: one GET of the daemon's cost view, computed from what it already stores. Starts no lookup of any kind.
  if (viewContext?.section === "cost") {
    const status = await client.usageCost();
    if (!("body" in status)) readErrors.push(`cost: ${status.error}`);
    return { ...emptySnapshot(), cost: { status }, readErrors, hydratedAt: new Date().toISOString() };
  }

  // USAGE: one GET of the provider read model, answered from the daemon's memory. Never the refresh route. Only
  // when the model has no usage rows does it read the config browser, to tell "off" from "not served".
  if (viewContext?.section === "usage") {
    const status = await client.providerStatus();
    if (!("model" in status)) readErrors.push(`provider status: ${status.error}`);
    let switchSetting: UsageRead["switchSetting"];
    if ("model" in status && !Array.isArray(status.model["usage"])) {
      const config = await safe<ConfigRead>("CONFIG", () => client.configBrowser());
      const entry = config?.entries.find((e) => e.key === "provider.usage_windows");
      switchSetting = config ? (entry ? { value: entry.value, source: entry.source } : "absent") : null;
    }
    return { ...emptySnapshot(), usage: { status, ...(switchSetting !== undefined ? { switchSetting } : {}) }, readErrors, hydratedAt: new Date().toISOString() };
  }

  // CONFIG never invokes fleet aggregation, host probes, queue enrichment or provider checks.
  // Failures replace earlier values with an explicit unavailable state.
  if (viewContext?.section === "config") {
    let configError: string | undefined;
    const passive = async <T>(label: string, read: () => Promise<unknown>): Promise<T | null> => {
      try { return await read() as T; } catch { readErrors.push(`${label}: unavailable`); return null; }
    };
    const [config, controlPlane, connections, pairRequests] = await Promise.all([
      passive<ConfigRead>("CONFIG", () => client.configBrowser().catch(error => {
        configError = error instanceof Error ? error.message : "Read failed; cause not identified.";
        throw error;
      })),
      passive<ControlPlaneRead>("control plane", () => client.health()),
      passive<ConnectionsRead>("Slack observation", () => client.connections()),
      // Instance & work's pairing requests: an in-memory, read-only list on this host.
      passive<PairRequestsRead>("pairing requests", async () => ({ requests: (await client.pairRequests()).requests, readAt: new Date().toISOString() })),
    ]);
    let daemonTarget = "unreported";
    try {
      const url = new URL(client.baseUrl);
      daemonTarget = url.origin + url.pathname.replace(/\/$/, "");
    } catch { /* no raw invalid target */ }
    return { ...emptySnapshot(), config, configError, controlPlane, connections, pairRequests, daemonTarget, hydratedAt: new Date().toISOString(), readErrors };
  }

  const readingOnly = viewContext?.section === "specs";
  const fileRoots = readingOnly ? await safe<Awaited<ReturnType<DaemonClient["fileRoots"]>>>("file-roots", () => client.fileRoots()) : null;
  const topologyLeaf = viewContext?.section === "topology" ? viewContext.drill.at(-1) : undefined;
  const wantsConnections = viewContext?.section === "connections";
  const wantsSpecs = !viewContext || viewContext.section === "specs" || topologyLeaf?.kind === "agent";
  const wantsTopologyScope = !viewContext || viewContext.section === "topology";
  // A pod's Recent tab shows its rig's window; the pod's other tabs draw none of it.
  const wantsRecent = wantsTopologyScope && (!topologyLeaf || topologyLeaf.kind === "host" || topologyLeaf.kind === "rig"
    || (topologyLeaf.kind === "pod" && viewContext?.viewTab === "recent"));
  const focusedTopology = !!viewContext && wantsTopologyScope && viewContext.viewTab !== "pulse";
  const broadReads = !readingOnly && !focusedTopology && !wantsConnections;
  // Seat rows (Q / WORK / NOW) join these four lists: only a seat's page and the drilled table tab show them.
  const seatQueueReads = broadReads || (focusedTopology && (topologyLeaf?.kind === "agent" || (!!topologyLeaf && viewContext?.viewTab === "table")));
  // Pulse's JUST FINISHED reads the whole instance. A seat's page reads its own RECENTLY FINISHED once
  // the inventory names its session, below; the drilled table tab shows none.
  const recentlyFinishedReads = broadReads;
  const seatFinishedReads = focusedTopology && topologyLeaf?.kind === "agent";
  // render.ts draws healthSummaryLine on the instance Table and on the rig/pod Table and Overview; those focused pages must load health too.
  const rendersHealthSummary = topologyLeaf?.kind === "agent"
    || (topologyLeaf?.kind === "host" && viewContext?.viewTab === "table")
    || ((topologyLeaf?.kind === "rig" || topologyLeaf?.kind === "pod") && (viewContext?.viewTab === "table" || viewContext?.viewTab === "overview"));
  const healthRequested = broadReads || viewContext?.viewTab === "health" || rendersHealthSummary;
  const wantsGraph = wantsTopologyScope && (!viewContext || viewContext.viewTab === "graph");
  // A pending pod/agent address needs every rig's seats to resolve.
  const pendingInventory = viewContext?.pendingDrill?.resource === "pod" || viewContext?.pendingDrill?.resource === "agent";
  // Agent detail: read the existing seat-effort report once per refresh. It reads
  // the running process and native transcript, never launches or restarts anything.
  const drillRig = [...(viewContext?.drill ?? [])].reverse().find((segment) => segment.kind === "rig")?.name
    ?? currentRigName
    ?? null;
  const seatEffortRef = topologyLeaf?.kind === "agent" && drillRig ? `${topologyLeaf.name}@${drillRig}` : null;
  // Topology's first paint reads only what Topology itself shows: its rigs, hosts and seats. Every other read waits for
  // the next pass (the live refresh runs it at once), so a slow health or attention read never holds the rigs back.
  const firstPaint = !!options.firstPaint && wantsTopologyScope;
  let deferred = false;
  const readNow = (wanted: boolean): boolean => {
    if (wanted && firstPaint) deferred = true;
    return wanted && !firstPaint;
  };
  const readHealth = readNow(healthRequested);
  const readQueues = readNow(seatQueueReads);

  const [instanceHealth, healthProjection, agg, summaries, library, review, streamItems, attention, blocked, inProgress, pending, instanceFinished, scopesRead, executionRead, sliceDetailRead, connectionsRead, seatEffortRead, hostsRead] = await Promise.all([
    safe<InstanceHealthRead>("health", () => client.health()),
    !readHealth ? Promise.resolve(null) : safe<HealthProjectionRead>("health-findings", () => client.healthFindings()),
    !readNow(broadReads) ? Promise.resolve(null) : safe<AttentionAggregateRead>("attention-aggregate", () => client.attentionAggregate()),
    readingOnly ? Promise.resolve(null) : safe<RigSummaryRead[]>("rigs-summary", () => client.rigsSummary()),
    readNow(wantsSpecs || wantsConnections) ? safe<SpecLibraryRead[]>("specs-library", () => client.specsLibrary()) : Promise.resolve(null),
    !readNow(broadReads) ? Promise.resolve(null) : safe<ReviewFleetRead>("review-fleet", () => client.reviewFleet()),
    !readNow(broadReads) ? Promise.resolve(null) : safe<StreamItemRead[]>("stream-tail", () => client.streamLatest()),
    // PULSE ▲ NEEDS YOU + ⧗ BLOCKED + ◌ PARKED — the shipped queue reads (increments 2/2b)
    !readQueues ? Promise.resolve(null) : safe<QueueItemRead[]>("queue-attention", () => client.queueAttention()),
    !readQueues ? Promise.resolve(null) : safe<QueueItemRead[]>("queue-blocked", () => client.queueBlocked()),
    !readQueues ? Promise.resolve(null) : safe<QueueItemRead[]>("queue-in-progress", () => client.queueInProgress()),
    // PULSE UP NEXT + JUST FINISHED lane reads (increment 3) — same shipped /list route
    !readQueues ? Promise.resolve(null) : safe<QueueItemRead[]>("queue-pending", () => client.queuePending()),
    !readNow(recentlyFinishedReads) ? Promise.resolve(null) : safe<QueueItemRead[]>("queue-recently-finished", () => client.queueRecentlyFinished()),
    !readNow(broadReads) ? Promise.resolve(null) : safe<{ missions: unknown[]; sourceObservation?: { state: string } }>("scopes", () => client.scopesDetailed() as Promise<{ missions: unknown[] }>),
    !readNow(broadReads) ? Promise.resolve(null) : safe<{ rows: unknown[] }>("execution", () => client.execution(executionMission ?? undefined) as Promise<{ rows: unknown[] }>),
    readNow(broadReads && !!sliceDetailName) && sliceDetailName
      ? safe<SliceDetailSnap>(`slice-detail(${sliceDetailName})`, () => client.sliceDetail(sliceDetailName))
      : Promise.resolve(null),
    wantsConnections ? safe<ConnectionsRead>("connections", () => client.connections()) : Promise.resolve(null),
    readNow(!!seatEffortRef) && seatEffortRef ? safe<SeatEffortRead>("seat-effort", () => client.seatEffort(seatEffortRef)) : Promise.resolve(null),
    // Every topology view lists the registered hosts, not only the views that read the attention aggregate.
    wantsTopologyScope ? safe<HostsRead>("hosts", () => client.hosts()) : Promise.resolve(null),
  ]);

  // Optional: an older daemon has no manifest route; the page then points at the CLI instead.
  const slackManifest = wantsConnections
    ? await (client.slackManifest() as Promise<SlackManifestRead>).then((m) => (typeof m?.url === "string" && typeof m?.yaml === "string" ? m : null), () => null)
    : null;

  const agentSpecNames = new Set((library ?? []).filter((entry) => entry.kind === "agent").map((entry) => entry.name));
  if (scopesRead?.sourceObservation?.state === "unavailable") readErrors.push("scopes: proof source updates unavailable; current HTTP basis only");
  if (review?.registryError) readErrors.push(`review-fleet registry: ${review.registryError}`);
  // A drilled-into host that isn't this one: its pages read none of this host's seats or queue changes.
  const drilledHost = viewContext?.section === "topology" ? viewContext.drill.find((segment) => segment.kind === "host")?.name : undefined;
  const remoteDrill = !!drilledHost && drilledHost !== (instanceHealth?.selfHostId?.trim() || "local");
  // Optional, like the Slack manifest: a failed read isn't a page failure. But it isn't an empty list either, so the seat
  // tables say check-in is unavailable, as `rig ps` does. Read only for the instance and rig tables that list them, and
  // only this daemon's, never a remote host's.
  const listsAssistants = !viewContext || (viewContext.section === "topology" && viewContext.viewTab === "table"
    && (topologyLeaf?.kind === "host" || topologyLeaf?.kind === "rig"));
  const connectedAssistantsPending = firstPaint && listsAssistants && !remoteDrill;
  const connectedAssistants = readNow(listsAssistants && !remoteDrill)
    ? await client.hostedMembers().then(connectedAssistantsOf,
      (error: unknown) => ({ unavailable: `the read failed: ${error instanceof Error ? error.message : String(error)}` }))
    : null;
  const recentTransitionsRig = currentRigName ?? (!viewContext ? summaries?.[0]?.name : null) ?? null;
  const recentTransitionsScope = topologyLeaf?.kind === "host"
    ? { kind: "instance" } as const
    : recentTransitionsRig ? { kind: "rig", rig: recentTransitionsRig } as const : null;
  const recentTransitions = readNow(wantsRecent && !!recentTransitionsScope && !remoteDrill) && recentTransitionsScope
    ? await safe<RecentTransitionSnap[]>(
        `queue-recent(${recentTransitionsScope.kind === "instance" ? "instance" : recentTransitionsScope.rig})`,
        () => client.queueRecentTransitions(recentTransitionsScope),
      )
    : null;

  // BLOCKED ON AGENTS label==referent (r1 finding): blockedOn is a qitem POINTER
  // for agent-blocks, so the blocking AGENT is that qitem's OWNER. Resolve each
  // via the shipped single-qitem daemon read (client.queueItem) — a BOUNDED
  // per-row lookup. Canonical human references take precedence even when their
  // local part starts with qitem-; typed and legacy gates are not local IDs.
  // A miss (gate name / closed blocker) degrades QUIETLY to the raw blockedOn at
  // render (honest) — this is enrichment, NOT a load-bearing read, so it must not
  // pollute readErrors / the "reads failed" status line (the blocked LIST read,
  // which IS load-bearing, already goes through safe()).
  const blockedResolved: QueueRead[] = await Promise.all(
    (blocked ?? []).map(async (item) => {
      const read = toQueueRead(item);
      if (read.blockedOn && !isHumanSeatSession(read.blockedOn) && read.blockedOn.startsWith("qitem-")) {
        const blocker = (await client.queueItem(read.blockedOn, { optional: true }).catch(() => null)) as QueueItemRead | null;
        read.blockerSession = blocker?.destinationSession ?? null;
      }
      return read;
    }),
  );

  // Topology: the local host expands to the daemon's rigs; a remote host
  // lists its rigs only when drilled into (below; per-rig start; the all-rigs
  // level is deliberately under-designed — founder capture).
  const rigs = [];
  const rigsDown: FleetSnapshot["hostsDown"] = [];
  const rigSpecRefs = new Map<string, string[]>(); // rig-spec name → agentRefs
  const rigConsumers = new Map<string, NonNullable<SpecEntry["consumers"]>>();
  // PULSE ◌ PARKED WITH BATON — the ps/activity side of the join, accumulated
  // across rigs from the SAME nodes read that feeds topology (no extra fetch):
  // one entry per agent seat WITH a canonical session (infra seats have none).
  const seatActivity: SeatActivitySummary[] = [];
  for (const rig of summaries ?? []) {
    const readInventory = wantsConnections ? connectionsRead?.configuration?.inboundDestination?.split("@")[1] === rig.name
      : !focusedTopology || (!remoteDrill && (topologyLeaf?.kind === "host" || currentRigName === rig.name)) || pendingInventory;
    const nodes = readInventory ? await safe<NodeInventoryRead[]>(`nodes(${rig.name})`, () => client.rigNodes(rig.id)) : null;
    for (const node of nodes ?? []) {
      if (node.nodeKind !== "agent" || !node.canonicalSessionName) continue;
      seatActivity.push({
        session: node.canonicalSessionName,
        // COMPACT lane form (r1 ruling): node.logicalId served verbatim — the
        // same value TABLE renders as the agent name — NOT reconstructed from
        // the session string (a hyphen split would be lossy).
        logicalId: node.logicalId,
        terminalActive: node.terminalActive ?? null,
        lastActivityAt: node.lastActivityAt ?? null,
      });
    }
    // slice-17: the topology graph view consumes the DECLARED §4.A graph read
    // (nodes + edges + overlay in one fetch); a failed read leaves the view
    // honest-empty with a NAMED error, never fabricated boxes.
    const graph = wantsGraph && (topologyLeaf?.kind === "host" || recentTransitionsRig === rig.name)
      ? await safe<import("./topology/graph-types.js").RigGraph>(`graph(${rig.name})`, () => client.rigGraph(rig.id))
      : null;
    const rigRow = {
      id: rig.id,
      name: rig.name,
      pods: nodes ? groupPods(nodes) : [],
      ...(!readInventory ? { inventoryNotLoaded: true } : nodes === null ? { inventoryUnavailable: true } : {}),
      ...(graph ? { graph } : {}),
      ...(rig.lifecycleState ? { lifecycleState: rig.lifecycleState } : {}),
      hasLiveAgents: rig.hasLiveAgents ?? null,
      authoredSpecName: undefined as string | undefined,
    };
    rigs.push(rigRow);
    const rigDown = !!rig.lifecycleState && rig.lifecycleState !== "running";
    // A rig that reads running can still have a seat restore keeps down: its summary leaves stopped seats out.
    const seatDown = !!nodes?.some((node) => node.nodeKind === "agent" && node.lifecycleState !== "running");
    // A focused view skips broad reads, but some show seat state too, so they read the rig's status for what restore keeps
    // down: a drilled rig's (or pod's) seat table, its default tab, its Overview's pod states and its seats' pages; and this
    // host's seat table, which lists every rig whose inventory it reads (above), never a remote host's.
    const statusInView = focusedTopology && (
      (drillRig === rig.name && (viewContext?.viewTab === "table" || viewContext?.viewTab === "overview" || topologyLeaf?.kind === "agent"))
      || (!remoteDrill && topologyLeaf?.kind === "host" && viewContext?.viewTab === "table"));
    const st = (rigDown || seatDown) && readNow(broadReads || statusInView)
      ? await safe<RigStatusRead>(`rig-status(${rig.name})`, () => client.rigStatus(rig.id))
      : null;
    markKeptDown(rigRow.pods, st?.perSeat);
    if (rig.lifecycleState && rigDown && readNow(broadReads)) {
      // rig-down leg (§4.A): summary lifecycleState verbatim, enriched by the
      // rig-status projection where it answers — composed BESIDE the items.
      const seatDetail = st && st.seatsTotal != null
        ? `${st.seatsRunning ?? 0}/${st.seatsTotal} seats running${st.seatsAttached ? ` · ${st.seatsAttached} attached` : ""}` : undefined;
      const statusWarnings = st?.warnings;
      const statusDetail = [seatDetail, ...(Array.isArray(statusWarnings) ? statusWarnings : [])].filter(Boolean).join("\n");
      rigsDown.push({
        hostId: `rig:${rig.name}`,
        status: st?.status ? `${rig.lifecycleState} (${st.status})` : rig.lifecycleState,
        ...(statusDetail ? { error: statusDetail } : {}),
      });
    }
    const spec = readNow(wantsSpecs || wantsConnections)
      ? await safe<RigSpecJsonRead>(`rig-spec(${rig.name})`, () => client.rigSpec(rig.id))
      : null;
    rigRow.authoredSpecName = spec?.name;
    if (spec?.name) rigConsumers.set(spec.name, [...(rigConsumers.get(spec.name) ?? []), { rig: rig.name, host: instanceHealth?.selfHostId?.trim() || "local", status: rig.lifecycleState ?? "unknown" }]);
    if (spec?.pods) {
      const refs = spec.pods.flatMap((p) =>
        (p.members ?? [])
          .map((m) => m.agentRef)
          .filter((r): r is string => !!r)
          .map((ref) => resolveAgentRef(ref, agentSpecNames)),
      );
      if (spec.name) rigSpecRefs.set(spec.name, refs);
    }
  }
  const seatSession = readNow(seatFinishedReads) ? seatActivity.find((seat) => seat.logicalId === topologyLeaf?.name)?.session : undefined;
  const seatFinished = seatSession
    ? await safe<QueueItemRead[]>("queue-recently-finished", () => client.queueRecentlyFinished(20, seatSession))
    : null;
  const aggHosts = agg?.hosts ?? [];
  const ownName = typeof hostsRead?.ownName === "string" ? sanitizeHostDisplayName(hostsRead.ownName) : undefined;
  const localHost: HostNode = {
    id: "local",
    name: instanceHealth?.selfHostId?.trim() || "local",
    displayName: ownName && ownName !== "localhost" ? ownName : undefined,
    reachable: true,
    rigs: rigs.sort(byRigName),
    ...(connectedAssistantsPending ? { connectedAssistantsPending: true } : {}),
    ...(connectedAssistants ? "unavailable" in connectedAssistants
      ? { connectedAssistantsUnavailable: connectedAssistants.unavailable } : { connectedAssistants: connectedAssistants.assistants } : {}),
  };
  // A remote host is any registered host, or one the attention aggregate answered for. Its reachability is the aggregate's
  // answer where there is one, else the registry's probe. Only a drilled-into remote host's rigs are read, through this
  // daemon's read-only forwarding: their names and states, never their seats. A registry entry for this host is this host.
  const registered = (hostsRead?.hosts ?? []).flatMap((h) => typeof h.id === "string" && h.id && h.id !== "local"
    ? [{ id: h.id, reachable: h.status === "reachable" ? true : h.status === "unreachable" ? false : null }] : []);
  const pullReceivers = new Set((hostsRead?.pullReceivers ?? []).flatMap((h) =>
    typeof h.id === "string" && h.id && h.id !== "local" ? [h.id] : []));
  const aggStatus = new Map(aggHosts.filter((h) => h.hostId !== "local").map((h) => [h.hostId, h.status]));
  const remoteIds = [...new Set([...aggStatus.keys(), ...registered.map((h) => h.id)])]
    .filter((id) => id !== localHost.name && !pullReceivers.has(id));
  const drilledRemote = remoteDrill && drilledHost && remoteIds.includes(drilledHost) ? drilledHost : null;
  const remoteRigs = drilledRemote
    ? await safe<RigSummaryRead[]>(`rigs-summary(${drilledRemote})`, () => client.rigsSummary(drilledRemote))
    : null;
  // ui.topology_remote_seats — an OPEN remote rig page may read that rig's seats through this daemon's read-only
  // `?host=` forwarding. The toggle is the daemon's resolved setting (config browser); a failed or absent read
  // keeps the shipped refusal line, never a fabricated page. Bounded: one config read only while a remote host is
  // drilled into, and one nodes read only for the open rig while the toggle is on.
  // The remote rig's nodes are read ONLY while the TABLE tab is open — the
  // one tab that renders them; the config-browser read below rides the same
  // gate, so no remote seat read happens on any other tab.
  const remoteSeatRig = drilledRemote && (topologyLeaf?.kind === "rig" || topologyLeaf?.kind === "pod" || topologyLeaf?.kind === "agent") && viewContext?.viewTab === "table" ? drillRig : null;
  // The toggle is read only while the TABLE tab holds the remote rig open (the
  // one tab that renders seats), and MEMOIZED per drilled host: later refreshes
  // on other tabs reuse it, so the CLI pointer keeps saying where seats are
  // read without re-issuing the config-browser read on every refresh.
  if (remoteSeatRig && drilledRemote) {
    const resolved = (await client.configBrowser().catch(() => null))?.entries?.find((entry) => entry.key === "ui.topology_remote_seats")?.value === true;
    remoteSeatsToggleMemo = { host: drilledRemote, on: resolved };
  }
  const topologyRemoteSeats = remoteSeatRig
    ? remoteSeatsToggleMemo?.on === true
    : (drilledRemote && remoteSeatsToggleMemo?.host === drilledRemote ? remoteSeatsToggleMemo.on : false);
  const remoteSeatRigId = topologyRemoteSeats ? (remoteRigs ?? []).find((rig) => rig.name === remoteSeatRig)?.id : undefined;
  const remoteNodes = remoteSeatRigId
    ? await safe<NodeInventoryRead[]>(`nodes(${remoteSeatRig})`, () => client.rigNodes(remoteSeatRigId, drilledRemote!))
    : null;
  const remoteInventory: Partial<HostNode["rigs"][number]> = remoteSeatRigId
    ? remoteNodes === null ? { inventoryUnavailable: true } : { pods: groupPods(remoteNodes) }
    : {};
  const remoteHosts: HostNode[] = remoteIds.map((id) => ({
    id,
    name: id,
    reachable: aggStatus.has(id)
      ? aggStatus.get(id) === "ok" ? true : aggStatus.get(id) === "unreachable" ? false : null
      : registered.find((h) => h.id === id)?.reachable ?? null,
    rigs: id === drilledRemote
      ? (remoteRigs ?? []).map((rig) => ({ id: rig.id, name: rig.name, lifecycleState: rig.lifecycleState, hasLiveAgents: rig.hasLiveAgents ?? null, pods: [], remoteHost: id, ...(rig.name === remoteSeatRig ? remoteInventory : {}) })).sort(byRigName)
      : [],
  }));
  const pullReceiverHosts = Array.from(pullReceivers, (id): HostNode => ({
    id,
    // Keep the navigation name stable even when health starts reporting the local host ID.
    name: `${PULL_RECEIVER_NAVIGATION_PREFIX}${id}`,
    reachable: null,
    pullReceiver: true,
    rigs: [],
  }));

  // Specs: RIG + AGENT land well by consuming the existing structured review
  // for BOTH kinds. WORKFLOW remains basics. Reviews are memoized by updatedAt.
  async function specReview(entry: SpecLibraryRead): Promise<SpecLibraryReviewRead | null> {
    const key = `${entry.id}@${entry.updatedAt ?? ""}`;
    const cached = reviewCache?.get(key);
    // Re-read the selected source: an on-disk edit need not update the library row.
    if (cached && viewContext?.drill.at(-1)?.name !== entry.name) return cached;
    const review = await safe<SpecLibraryReviewRead>(`spec-review(${entry.name})`, () => client.specLibraryReview(entry.id));
    if (review && reviewCache) reviewCache.set(key, review);
    return review;
  }

  const reviewed = new Map<string, SpecLibraryReviewRead>();
  await Promise.all(
    (wantsSpecs ? library ?? [] : []).filter((entry) => entry.kind !== "workflow").map(async (entry) => {
      const detail = await specReview(entry);
      if (detail) reviewed.set(entry.id, detail);
    }),
  );

  const reviewedRigRefs = new Map<string, string[]>();
  for (const entry of library ?? []) {
    const detail = reviewed.get(entry.id);
    if (entry.kind !== "rig" || detail?.kind !== "rig" || detail.format !== "pod_aware") continue;
    const refs: string[] = [];
    for (const pod of detail.pods ?? []) {
      for (const member of pod.members) {
        const ref = resolveAgentRef(member.agentRef, agentSpecNames);
        refs.push(ref);
      }
    }
    reviewedRigRefs.set(entry.name, refs);
  }
  const allRigRefs = new Map([...rigSpecRefs, ...reviewedRigRefs]);

  const specs: SpecEntry[] = await Promise.all(
    (library ?? []).map(async (entry): Promise<SpecEntry> => {
      const base = {
        name: entry.name,
        version: entry.version,
        sourcePath: entry.sourcePath,
        resolvedSourcePath: entry.resolvedSourcePath,
        sourceType: entry.sourceType,
        relativePath: entry.relativePath,
        consumers: readingOnly ? undefined : entry.kind === "rig" ? rigConsumers.get(entry.name) ?? [] : entry.kind === "agent" ? localHost.rigs.flatMap((rig) => rig.pods.flatMap((pod) => pod.agents.filter((agent) => agent.spec === entry.name).map((agent) => ({ rig: rig.name, host: localHost.name, agent: agent.name, runtime: agent.runtime, model: agent.model, status: agent.status })))) : undefined,
      };
      const detail = reviewed.get(entry.id);
      const sourceUnavailable = readErrors.find((error) => error.startsWith(`spec-review(${entry.name}):`)) ?? "source review unavailable";
      if (entry.kind === "rig") {
        if (detail?.kind !== "rig") return { ...base, kind: "rig", sourceUnavailable, agentRefs: allRigRefs.get(entry.name) ?? [] };
        const pods = detail.format === "pod_aware"
          ? (detail.pods ?? []).map((pod) => ({
              ...pod,
              members: pod.members.map((member) => ({
                ...member,
                agentRef: resolveAgentRef(member.agentRef, agentSpecNames),
              })),
            }))
          : undefined;
        return {
          ...base,
          kind: "rig",
          description: authoredDescription(detail.raw),
          sourceState: detail.sourceState,
          format: detail.format,
          agentRefs: allRigRefs.get(entry.name) ?? [],
          ...(pods ? { pods } : {}),
          ...(detail.edges ? { edges: detail.edges } : {}),
          ...(detail.graph ? { graph: detail.graph } : {}),
          ...(detail.raw ? { raw: detail.raw } : {}),
          ...(detail.kind === "rig" && detail.format === "legacy" && detail.nodes ? { legacyNodes: detail.nodes } : {}),
        };
      }
      if (entry.kind === "agent") {
        const usedByRigs = [...allRigRefs.entries()].filter(([, refs]) => refs.includes(entry.name)).map(([rig]) => rig);
        const review = detail?.kind === "agent" ? detail : null;
        const truth = agentSpecTruth(review?.raw);
        const resources = {
          skills: review?.resources?.skills ?? [],
          guidance: review?.resources?.guidance ?? [],
          plugins: review?.resources?.plugins ?? [],
          subagents: review?.resources?.subagents ?? [],
        };
        return {
          ...base,
          kind: "agent",
          ...(!review ? { sourceUnavailable } : {}),
          usedByRigs,
          namespace: agentNamespace(entry.relativePath),
          sourceState: review?.sourceState,
          runtime: truth.runtime,
          ...(review?.description ? { description: review.description } : {}),
          skills: truth.skills.length > 0 ? truth.skills : resources.skills,
          hasGuidance: resources.guidance.length > 0,
          profiles: review?.profiles?.map((profile) => profile.name) ?? [],
          resources,
          ...(review?.startup?.files ? { startupFiles: review.startup.files } : {}),
          ...(review?.raw ? { raw: review.raw } : {}),
        };
      }
      return {
        ...base,
        kind: "workflow",
        ...(entry.rolesCount != null ? { rolesCount: entry.rolesCount } : {}),
        ...(entry.stepsCount != null ? { stepsCount: entry.stepsCount } : {}),
        ...(entry.status ? { workflowStatus: entry.status } : {}),
      };
    }),
  );

  // Needs-You: composeNeedsYou verbatim; host-down BESIDE.
  const items = review?.needsYou?.items ?? [];
  const needs = items.map(toNeedsItem);
  const hostsDown = [
    ...aggHosts
      .filter((h) => h.status !== "ok")
      .map((h) => ({ hostId: h.hostId, status: h.status, ...(h.error ? { error: h.error } : {}) })),
    ...rigsDown,
  ];
  const execution = (executionRead?.rows?.[0] ?? null) as FleetSnapshot["execution"];

  return {
    connections: connectionsRead,
    // Keep the address even when the read failed: the detail page then says the
    // report was not read instead of silently omitting the effort section.
    ...(seatEffortRef ? { seatEffort: { seatRef: seatEffortRef, report: seatEffortRead } } : {}),
    controlPlane: instanceHealth,
    slackManifest,
    daemonTarget: (() => { try { const u = new URL(client.baseUrl); return `${u.protocol}//${u.host}${u.pathname}`; } catch { return "unreported"; } })(),
    health: healthProjection
      ? {
          availability: "loaded",
          evaluatedAt: healthProjection.evaluatedAt,
          total: healthProjection.total,
          truncated: healthProjection.truncated,
          records: healthProjection.records,
          ...(healthProjection.coverage?.length ? { coverage: healthProjection.coverage } : {}),
        }
      : healthRequested ? { availability: readHealth ? "unavailable" : "pending", evaluatedAt: null, total: 0, truncated: false, records: [] } : undefined,
    hosts: [localHost, ...remoteHosts, ...pullReceiverHosts],
    ...(topologyRemoteSeats ? { topologyRemoteSeats: true } : {}),
    specs,
    specsLoaded: wantsSpecs && library != null,
    fileRoots: fileRoots?.roots,
    needs,
    humanQueueProbed: review != null && !review.registryError && Array.isArray(review.hosts) && review.hosts.length > 0
      && review.hosts.every((host) => host.status.status === "ok"),
    scopes: (scopesRead?.missions ?? []) as FleetSnapshot["scopes"],
    execution,
    executionMission: executionMission ?? execution?.mission ?? null,
    sliceDetail: sliceDetailRead,
    sliceDetailName: sliceDetailName ?? null,
    ...(recentTransitions && recentTransitionsScope
      ? {
          recentTransitions,
          recentTransitionsScope,
          ...(recentTransitionsScope.kind === "rig" ? { recentTransitionsRig: recentTransitionsScope.rig } : {}),
        }
      : {}),
    attention: (attention ?? []).map(toQueueRead),
    queueCoverage: !seatQueueReads ? undefined
      : !readQueues ? "pending"
      : [attention, blocked, inProgress, pending].some(rows => rows === null) ? "unavailable"
      // Existing /list defaults cap the first three reads at 100; pending requests 50.
      : [attention, blocked, inProgress].some(rows => rows!.length >= 100) || pending!.length >= 50 ? "partial"
      : "complete",
    blocked: blockedResolved,
    inProgress: (inProgress ?? []).map(toQueueRead),
    seatActivity,
    pending: (pending ?? []).map(toQueueRead),
    recentlyFinished: (seatFinished ?? instanceFinished ?? []).map(toQueueRead),
    hydratedAt: new Date().toISOString(),
    hostsDown,
    stream: (streamItems ?? []).map((s) => ({ tsEmitted: s.tsEmitted, sourceSession: s.sourceSession, body: s.body })),
    readErrors,
    ...(deferred ? { pendingReads: true as const } : {}),
  };
}

function authoredDescription(raw?: string): string | undefined {
  try {
    const doc = parseYaml(raw ?? "") as { summary?: unknown; description?: unknown; metadata?: { description?: unknown } } | null;
    // RigSpec summary takes precedence over legacy authored descriptions.
    return [doc?.summary, doc?.description, doc?.metadata?.description]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  } catch { return undefined; }
}
