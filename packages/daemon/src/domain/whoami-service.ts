import { resolveCurrentSessionAddress, seatReleasedAddress } from "./session-registry.js";
import type Database from "better-sqlite3";
import type { RigRepository } from "./rig-repository.js";
import type { SessionRegistry } from "./session-registry.js";
import type { TranscriptStore } from "./transcript-store.js";
import { resolveWorkspaceContext, type WhoamiWorkspaceBlock } from "./workspace/workspace-resolver.js";
import { rigStillBeingBuilt } from "./rigs-being-built.js";
import { shownHubUrl } from "./network/network-requests.js";
import { closedAsEnded, currentNetworkInstructions } from "./network/network-instructions.js";

export interface WhoamiResult {
  resolvedBy: "node_id" | "session_name";
  identity: {
    rigId: string;
    rigName: string;
    nodeId: string;
    logicalId: string;
    attachmentType: "tmux" | "external_cli";
    podId: string | null;
    podNamespace: string | null;
    podLabel: string | null;
    memberId: string;
    memberLabel: string | null;
    sessionName: string | null;
    senderAddress: string | null;
    runtime: string;
    cwd: string | null;
    agentRef: string | null;
    profile: string | null;
    resolvedSpecName: string | null;
    resolvedSpecVersion: string | null;
    /** The seat's active network binding (`rig network connect`), present only while it has one: the binding id, the
     *  seat's address on the hub, and the hub, with any query hidden as `rig network status` shows it. The peers it can
     *  ask are `rig network peers`'. */
    networkBinding?: { id: string; hubSeat: string; connection: string | null; network: string | null; hubUrl: string; requestExample?: string;
      /** The seat's standing instructions for this network, which OpenRig gave it (network-instructions.ts), so a seat whose
       *  conversation moved on can read them again. Present once given. */
      instructions?: string };
  };
  peers: Array<{
    logicalId: string;
    sessionName: string | null;
    runtime: string;
    podId: string | null;
    podNamespace: string | null;
    memberId: string;
  }>;
  /**
   * OPR.99.0.6.1 — the peers[] roster contract, stated in-band so a fresh
   * agent cannot misread the field. `peers[]` is the same-rig ROSTER excluding
   * self (no edge/status filter); `edges{}` is the directional graph;
   * `rig ps --nodes` is the node inventory including self + live state.
   * Additive note only — `peers[]` name and shape are unchanged.
   */
  peersNote: string;
  /** Present only while `rig up` is still creating this rig's seats and edges (#2871): the peers and edges are the ones
   *  created so far, and more may come. Absent once the rig is built, and for every rig not being built now. */
  rosterState?: "building";
  edges: {
    outgoing: Array<{ kind: string; to: { logicalId: string; sessionName: string | null } }>;
    incoming: Array<{ kind: string; from: { logicalId: string; sessionName: string | null } }>;
  };
  transcript: {
    enabled: boolean;
    path: string | null;
    tailCommand: string | null;
    grepCommand: string | null;
  };
  commands: {
    sendExamples: string[];
    captureExamples: string[];
  };
  contextUsage?: import("./types.js").ContextUsage;
  /** PL-012 Token / Context Usage Surface v0 — runtime-specific context
   *  detail surfaced alongside the cross-runtime contextUsage primitive.
   *  Codex: threadId from the stored resume token. Claude Code: resumeToken
   *  + current usage from the context-usage sample. Terminal: null. */
  runtimeContext?: RuntimeContext | null;
  /** PL-007 Workspace Primitive v0 — typed workspace block when the
   *  rig's RigSpec declares one. null when the rig has no workspace
   *  declaration; agents fall back to cwd-only orientation. */
  workspace?: WhoamiWorkspaceBlock | null;
  /** W3 explicit current-seat diagnostic; omitted from ordinary whoami reads. */
  permissionDrift?: import("./permission-drift.js").PermissionDriftDiagnostic | null;
}

export type RuntimeContext =
  | {
      runtime: "codex";
      threadId: string | null;
      conversationId: string | null;
      estimatedTokens: number | null;
      lastSampledAt: string | null;
    }
  | {
      runtime: "claude-code";
      resumeToken: string | null;
      estimatedTokens: number | null;
      lastSampledAt: string | null;
    };

export class WhoamiAmbiguousError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WhoamiAmbiguousError";
  }
}

interface NodeRow {
  id: string;
  rig_id: string;
  logical_id: string;
  role: string | null;
  runtime: string | null;
  cwd: string | null;
  pod_id: string | null;
  agent_ref: string | null;
  profile: string | null;
  label: string | null;
  resolved_spec_name: string | null;
  resolved_spec_version: string | null;
}

interface SessionRow {
  id: string;
  node_id: string;
  session_name: string;
  status: string;
}

interface EdgeRow {
  source_id: string;
  target_id: string;
  kind: string;
}

interface PodRow {
  id: string;
  label: string | null;
  namespace: string | null;
}

interface BindingRow {
  attachment_type: string | null;
  tmux_session: string | null;
  external_session_name: string | null;
}

interface WhoamiDeps {
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  transcriptStore: TranscriptStore;
  contextUsageStore?: import("./context-usage-store.js").ContextUsageStore;
}

/** Said first in `peersNote` while the rig is still being built, so a seat doesn't plan around a teammate that hasn't been
 *  created yet. Exported for the CLI's bounded note. */
export const ROSTER_BUILDING_NOTE = "rosterState = building: `rig up` is still creating this team's seats and edges, so the peers and edges "
  + "below are only the ones created so far and more may come; run `rig whoami` again once `rig up` finishes. ";

export class WhoamiService {
  private db: Database.Database;
  private rigRepo: RigRepository;
  private sessionRegistry: SessionRegistry;
  private transcriptStore: TranscriptStore;
  private contextUsageStore: import("./context-usage-store.js").ContextUsageStore | null;

  constructor(deps: WhoamiDeps) {
    this.db = deps.db;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.transcriptStore = deps.transcriptStore;
    this.contextUsageStore = deps.contextUsageStore ?? null;
  }

  /** A node has at most one active binding (idx_network_bindings_active_node). A database from before the network
   *  connector has no table, and so no binding. */
  private activeNetworkBinding(nodeId: string): WhoamiResult["identity"]["networkBinding"] {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'network_bindings'").get()) return undefined;
    const row = this.db.prepare("SELECT id, hub_seat AS hubSeat, connection_id AS connection, network_id AS network, hub_url AS hubUrl FROM network_bindings WHERE node_id = ? AND state = 'active'")
      .get(nodeId) as { id: string; hubSeat: string; connection: string | null; network: string | null; hubUrl: string } | undefined;
    if (!row) return undefined;
    // The latest notice given to this binding: an earlier binding's on the same connection isn't this one's, so none is named
    // until this binding's first pass gives its own.
    const mine = currentNetworkInstructions(this.db, { nodeId, connectionId: row.connection, networkId: row.network }, row.id);
    const instructions = mine && !closedAsEnded(this.db, mine) ? mine.id : undefined;
    return { id: row.id, hubSeat: row.hubSeat, connection: row.connection, network: row.network, hubUrl: shownHubUrl(row.hubUrl),
      requestExample: "rig network request <peer> --id <request-id> --body-file <file>", ...(instructions ? { instructions } : {}) };
  }

  private senderAddress(sessionName: string, nodeId: string): string {
    const current = resolveCurrentSessionAddress(this.db, sessionName);
    return current && resolveCurrentSessionAddress(this.db, current.senderAddress)?.nodeId === nodeId
      ? current.senderAddress : sessionName;
  }

  resolve(query: { nodeId?: string; sessionName?: string; targetRepoOverride?: string; compact?: boolean }): WhoamiResult | null {
    let nodeRow: NodeRow | undefined;
    let resolvedBy: "node_id" | "session_name";
    let currentSessionName: string | null;

    if (query.nodeId) {
      nodeRow = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(query.nodeId) as NodeRow | undefined;
      if (!nodeRow) return null;
      resolvedBy = "node_id";
      currentSessionName = this.getCurrentSessionName(nodeRow.id, nodeRow.rig_id);
    } else if (query.sessionName) {
      // Find sessions matching this name — check for ambiguity across rigs
      const current = resolveCurrentSessionAddress(this.db, query.sessionName);
      const savedRows = current && current.sessionName !== query.sessionName
        ? this.db.prepare("SELECT * FROM sessions WHERE id=?").all(current.sessionId) as SessionRow[]
        : this.db.prepare("SELECT * FROM sessions WHERE session_name = ? ORDER BY id DESC").all(query.sessionName) as SessionRow[];
      const sessionRows = savedRows.filter(s => !seatReleasedAddress(this.db, s.node_id, query.sessionName!));

      if (sessionRows.length === 0) return null;

      // Check distinct rigs
      const rigBySession = new Map<string, string>();
      for (const sess of sessionRows) {
        const node = this.db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(sess.node_id) as { rig_id: string } | undefined;
        if (node) rigBySession.set(sess.id, node.rig_id);
      }
      let rigIds = new Set(rigBySession.values());
      if (rigIds.size > 1) {
        // An archived rig of the same name counts only when no active one has it,
        // unless its session with this name is still running
        const runningRigIds = new Set(sessionRows.filter((s) => s.status === "running").map((s) => rigBySession.get(s.id)));
        const activeRigIds = new Set([...rigIds].filter((rigId) =>
          this.db.prepare("SELECT 1 FROM rigs WHERE id = ? AND archived_at IS NULL").get(rigId) !== undefined));
        if (activeRigIds.size > 0) rigIds = new Set([...rigIds].filter((rigId) => activeRigIds.has(rigId) || runningRigIds.has(rigId)));
      }

      if (rigIds.size > 1) {
        throw new WhoamiAmbiguousError(
          `Session '${query.sessionName}' is ambiguous — found in ${rigIds.size} rigs. Use --node-id instead.`
        );
      }

      const sess = sessionRows.find((s) => rigIds.has(rigBySession.get(s.id) ?? "")) ?? sessionRows[0]!;
      nodeRow = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(sess.node_id) as NodeRow | undefined;
      if (!nodeRow) return null;
      resolvedBy = "session_name";
      currentSessionName = this.getCurrentSessionName(nodeRow.id, nodeRow.rig_id);
    } else {
      return null;
    }

    // Get rig
    const rig = this.rigRepo.getRig(nodeRow.rig_id);
    if (!rig) return null;

    // Derive member identity
    const parts = nodeRow.logical_id.split(".");
    const memberId = parts.length > 1 ? parts.slice(1).join(".") : nodeRow.logical_id;

    // Get pod info
    let podLabel: string | null = null;
    let podNamespace: string | null = null;
    if (nodeRow.pod_id) {
      const pod = this.db.prepare("SELECT * FROM pods WHERE id = ?").get(nodeRow.pod_id) as PodRow | undefined;
      podLabel = pod?.label ?? null;
      podNamespace = pod?.namespace ?? null;
    }

    // If resolved by nodeId, get current session name
    if (resolvedBy === "node_id") {
      currentSessionName = this.getCurrentSessionName(nodeRow.id, nodeRow.rig_id);
    }

    // Build identity
    const binding = this.db
      .prepare("SELECT attachment_type, tmux_session, external_session_name FROM bindings WHERE node_id = ?")
      .get(nodeRow.id) as BindingRow | undefined;

    const identity: WhoamiResult["identity"] = {
      rigId: nodeRow.rig_id,
      rigName: rig.rig.name,
      nodeId: nodeRow.id,
      logicalId: nodeRow.logical_id,
      attachmentType: (binding?.attachment_type as WhoamiResult["identity"]["attachmentType"]) ?? "tmux",
      podId: nodeRow.pod_id,
      podNamespace,
      podLabel,
      memberId,
      memberLabel: nodeRow.label,
      sessionName: currentSessionName,
      senderAddress: currentSessionName ? this.senderAddress(currentSessionName, nodeRow.id) : null,
      runtime: nodeRow.runtime ?? "unknown",
      cwd: nodeRow.cwd,
      agentRef: nodeRow.agent_ref,
      profile: nodeRow.profile,
      resolvedSpecName: nodeRow.resolved_spec_name,
      resolvedSpecVersion: nodeRow.resolved_spec_version,
    };
    const networkBinding = this.activeNetworkBinding(nodeRow.id);
    if (networkBinding) identity.networkBinding = networkBinding;

    // Build peers — other nodes in this rig with their current sessions
    const peers: WhoamiResult["peers"] = [];
    for (const peerNode of rig.nodes) {
      if (peerNode.id === nodeRow.id) continue;
      const peerParts = peerNode.logicalId.split(".");
      const peerMemberId = peerParts.length > 1 ? peerParts.slice(1).join(".") : peerNode.logicalId;
      const peerSessionName = this.getCurrentSessionName(peerNode.id, nodeRow.rig_id);
      let peerPodNamespace: string | null = null;
      if (peerNode.podId) {
        const peerPod = this.db.prepare("SELECT namespace FROM pods WHERE id = ?").get(peerNode.podId) as { namespace: string | null } | undefined;
        peerPodNamespace = peerPod?.namespace ?? null;
      }

      peers.push({
        logicalId: peerNode.logicalId,
        sessionName: peerSessionName,
        runtime: peerNode.runtime ?? "unknown",
        podId: peerNode.podId ?? null,
        podNamespace: peerPodNamespace,
        memberId: peerMemberId,
      });
    }

    // Build edges — classify as outgoing/incoming relative to this node
    const outgoing: WhoamiResult["edges"]["outgoing"] = [];
    const incoming: WhoamiResult["edges"]["incoming"] = [];

    const edgeRows = this.db
      .prepare("SELECT source_id, target_id, kind FROM edges WHERE rig_id = ?")
      .all(nodeRow.rig_id) as EdgeRow[];

    // Build node ID → logicalId + sessionName map
    const nodeMap = new Map<string, { logicalId: string; sessionName: string | null }>();
    for (const n of rig.nodes) {
      nodeMap.set(n.id, {
        logicalId: n.logicalId,
        sessionName: this.getCurrentSessionName(n.id, nodeRow.rig_id),
      });
    }

    for (const edge of edgeRows) {
      if (edge.source_id === nodeRow.id) {
        const target = nodeMap.get(edge.target_id);
        if (target) {
          outgoing.push({ kind: edge.kind, to: { logicalId: target.logicalId, sessionName: target.sessionName } });
        }
      } else if (edge.target_id === nodeRow.id) {
        const source = nodeMap.get(edge.source_id);
        if (source) {
          incoming.push({ kind: edge.kind, from: { logicalId: source.logicalId, sessionName: source.sessionName } });
        }
      }
    }

    // Build transcript info
    const transcriptEnabled = this.transcriptStore.enabled && currentSessionName !== null;
    const transcriptPath = currentSessionName && transcriptEnabled
      ? this.transcriptStore.getTranscriptPath(rig.rig.name, currentSessionName)
      : null;

    const transcript: WhoamiResult["transcript"] = {
      enabled: transcriptEnabled,
      path: transcriptPath,
      tailCommand: transcriptEnabled ? `rig transcript ${currentSessionName} --tail 100` : null,
      grepCommand: transcriptEnabled ? `rig transcript ${currentSessionName} --grep <pattern>` : null,
    };

    // Build command examples from peers
    const reachablePeers = peers.filter((p) => p.sessionName !== null);
    const sendExamples = reachablePeers.slice(0, 3).map((p) => `rig send ${p.sessionName} 'message' --verify`);
    const captureExamples = reachablePeers.slice(0, 3).map((p) => `rig capture ${p.sessionName}`);

    // Context usage. OPR.0.4.0.27: compact whoami SKIPS the contextUsageStore
    // lookup entirely (the every-boot token win + the daemon compute skip);
    // --full keeps it.
    const contextUsage = (!query.compact && this.contextUsageStore && currentSessionName)
      ? this.contextUsageStore.getForNode(nodeRow.id, currentSessionName)
      : undefined;

    // PL-012: runtime-specific context block. Codex/Claude Code surface
    // additional debug-friendly detail; terminal seats have no
    // conversation context and report null. OPR.0.4.0.27: skipped when compact.
    const runtimeContext = query.compact
      ? undefined
      : this.computeRuntimeContext(nodeRow.id, identity.runtime, contextUsage);

    // PL-007: workspace block resolved from RigSpec.workspace. activeRepo
    // resolves per-rig default first; envOverride lets per-session
    // OPENRIG_TARGET_REPO override (subject to repo-name validation).
    const workspaceSpec = this.rigRepo.getRigWorkspace(nodeRow.rig_id);
    const workspace = resolveWorkspaceContext({
      spec: workspaceSpec,
      cwd: nodeRow.cwd,
      envOverride: query.targetRepoOverride ?? process.env["OPENRIG_TARGET_REPO"] ?? null,
    });

    const building = rigStillBeingBuilt(this.db, nodeRow.rig_id);
    return {
      resolvedBy,
      identity,
      peers,
      ...(building ? { rosterState: "building" as const } : {}),
      peersNote: (building ? ROSTER_BUILDING_NOTE : "")
        + "peers = this rig's roster excluding self (no edge filter); edges = directional relationships; use `rig ps --nodes` for node inventory including self + live state",
      edges: { outgoing, incoming },
      transcript,
      commands: { sendExamples, captureExamples },
      contextUsage,
      runtimeContext,
      workspace,
    };
  }

  /** PL-012: produce the runtime-specific context block. v0 surfaces
   *  what the daemon already has captured without taking on new pid /
   *  log lookups (those need helper plumbing across the daemon's tmux
   *  adapter). When data isn't available, fields return null honestly
   *  instead of fabricating. Terminal seats: null entire block. */
  private computeRuntimeContext(
    nodeId: string,
    runtime: string,
    contextUsage: import("./types.js").ContextUsage | undefined,
  ): RuntimeContext | null {
    if (runtime === "terminal") return null;

    const totalIn = contextUsage?.totalInputTokens ?? 0;
    const totalOut = contextUsage?.totalOutputTokens ?? 0;
    const estimatedTokens = (contextUsage?.availability === "known")
      ? (totalIn + totalOut) || null
      : null;
    const lastSampledAt = contextUsage?.sampledAt ?? null;

    if (runtime === "codex") {
      // #122: launch captures the Codex thread id and stores it as the
      // session's resume token (resume_type codex_id), the same value the
      // context monitor reads usage by. Only a verified token is a thread id:
      // an attempted resume (recordResumeAttempt) or a failed probe keeps a
      // token whose probe status is not 'resumable'. conversationId has no
      // source yet.
      const latest = this.latestResumeRow(nodeId);
      return {
        runtime: "codex",
        threadId: latest?.resume_type === "codex_id" && latest.resume_last_probe_status === "resumable"
          ? latest.resume_token
          : null,
        conversationId: null,
        estimatedTokens,
        lastSampledAt,
      };
    }
    if (runtime === "claude-code") {
      return {
        runtime: "claude-code",
        resumeToken: this.latestResumeRow(nodeId)?.resume_token ?? null,
        estimatedTokens,
        lastSampledAt,
      };
    }
    // Unknown runtime: surface null until the daemon learns the
    // runtime's context exposure shape. PL-005 honest-degradation.
    return null;
  }

  /** resumeToken lives on sessions.resume_token (migration 006).
   *  Read the most-recent session for this node. */
  private latestResumeRow(nodeId: string): { resume_token: string | null; resume_type: string | null; resume_last_probe_status: string | null } | null {
    try {
      const row = this.db
        .prepare("SELECT resume_token, resume_type, resume_last_probe_status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
        .get(nodeId) as { resume_token: string | null; resume_type: string | null; resume_last_probe_status: string | null } | undefined;
      return row ?? null;
    } catch {
      // Migration absent (test harness) — surface null honestly.
      return null;
    }
  }

  private getCurrentSessionName(nodeId: string, rigId: string): string | null {
    // Prefer binding's current transport/session anchor
    const binding = this.db
      .prepare("SELECT tmux_session, external_session_name FROM bindings WHERE node_id = ?")
      .get(nodeId) as { tmux_session: string | null; external_session_name: string | null } | undefined;
    if (binding?.tmux_session) return binding.tmux_session;
    if (binding?.external_session_name) return binding.external_session_name;

    // Fall back to newest session by ULID
    const sess = this.db
      .prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId) as { session_name: string } | undefined;

    return sess?.session_name ?? null;
  }
}
