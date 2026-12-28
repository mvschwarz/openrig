import { pendingSeatRenameError, SeatRenamePendingError } from "./seat-rename-paths.js";
import type Database from "better-sqlite3";
import type { RigRepository } from "./rig-repository.js";
import type { PodRepository } from "./pod-repository.js";
import { SessionAddressConflict, type SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import type { PersistedEvent } from "./types.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { TranscriptStore } from "./transcript-store.js";
import { startTmuxTranscriptCapture } from "./transcript-capture.js";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

export type SelfAttachSuccess = {
  ok: true;
  nodeId: string;
  logicalId: string;
  sessionId: string;
  sessionName: string;
  senderAddress: string;
  attachmentType: "tmux" | "external_cli";
  env: {
    OPENRIG_NODE_ID: string;
    OPENRIG_SESSION_NAME: string;
    // OPR.0.4.3.28 B3 — activity env echoed for the caller's shell to export.
    OPENRIG_RUNTIME?: string;
    OPENRIG_URL?: string;
    OPENRIG_ACTIVITY_HOOK_TOKEN?: string;
  };
};

export type SelfAttachFailureCode =
  | "rig_not_found"
  | "node_not_found"
  | "pod_not_found"
  | "already_bound"
  | "duplicate_logical_id"
  | "invalid_member_name"
  | "runtime_required"
  | "runtime_mismatch"
  | "tmux_server_mismatch"
  | "address_conflict"
  | "rename_committed_moves_pending";

export type SelfAttachResult =
  | SelfAttachSuccess
  | { ok: false; code: SelfAttachFailureCode; error: string };

interface SelfAttachServiceDeps {
  db: Database.Database;
  rigRepo: RigRepository;
  podRepo: PodRepository;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  tmuxAdapter?: TmuxAdapter;
  verifyOmpAdoptedStorage?: (sessionName: string) => Promise<unknown>;
  tmuxServer?: { socketPath?: string; mode: "inherit" | "isolated" };
  transcriptStore?: TranscriptStore;
  claudeContextProvisioner?: {
    ensureContextCollector(binding: { nodeId?: string; cwd?: string | null; tmuxSession?: string | null }): void;
  };
  // OPR.0.4.3.28 B3 — the daemon's resolved activity url+token, echoed into the
  // self-attach RESPONSE env so the caller's shell (and any agent it starts)
  // can reach the ingest endpoint. This is a returned env for the caller to
  // export — NOT a mutation of an already-running process.
  activityEnv?: { url?: string; token?: string };
}

interface AttachToNodeOptions {
  rigId: string;
  logicalId: string;
  runtime?: string;
  cwd?: string;
  displayName?: string;
  context?: SelfAttachContext;
}

interface AttachToPodOptions {
  rigId: string;
  podNamespace: string;
  memberName: string;
  runtime: string;
  cwd?: string;
  displayName?: string;
  context?: SelfAttachContext;
}

interface ExternalCliAttachContext {
  attachmentType: "external_cli";
  sessionName?: string;
}

interface TmuxAttachContext {
  attachmentType: "tmux";
  tmuxSession: string;
  tmuxWindow?: string;
  tmuxPane?: string;
  tmuxSocketPath?: string;
}

export type SelfAttachContext = ExternalCliAttachContext | TmuxAttachContext;

export class SelfAttachService {
  private readonly verifyOmpAdoptedStorage?: SelfAttachServiceDeps["verifyOmpAdoptedStorage"];
  readonly db: Database.Database;
  private rigRepo: RigRepository;
  private podRepo: PodRepository;
  private sessionRegistry: SessionRegistry;
  private eventBus: EventBus;
  private tmuxAdapter: TmuxAdapter | null;
  private transcriptStore: TranscriptStore | null;
  private claudeContextProvisioner: SelfAttachServiceDeps["claudeContextProvisioner"] | null;
  private activityEnv: { url?: string; token?: string };
  private tmuxServer: SelfAttachServiceDeps["tmuxServer"];

  constructor(deps: SelfAttachServiceDeps) {
    this.verifyOmpAdoptedStorage = deps.verifyOmpAdoptedStorage;
    if (deps.db !== deps.rigRepo.db) throw new Error("SelfAttachService: rigRepo must share the same db handle");
    if (deps.db !== deps.podRepo.db) throw new Error("SelfAttachService: podRepo must share the same db handle");
    if (deps.db !== deps.sessionRegistry.db) throw new Error("SelfAttachService: sessionRegistry must share the same db handle");
    if (deps.db !== deps.eventBus.db) throw new Error("SelfAttachService: eventBus must share the same db handle");
    this.db = deps.db;
    this.rigRepo = deps.rigRepo;
    this.podRepo = deps.podRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.eventBus = deps.eventBus;
    this.tmuxAdapter = deps.tmuxAdapter ?? null;
    this.tmuxServer = deps.tmuxServer;
    this.transcriptStore = deps.transcriptStore ?? null;
    this.activityEnv = deps.activityEnv ?? {};
    this.claudeContextProvisioner = deps.claudeContextProvisioner ?? null;
  }

  async attachToNode(opts: AttachToNodeOptions): Promise<SelfAttachResult> {
    const serverFailure = this.checkTmuxServer(opts.context);
    if (serverFailure) return serverFailure;
    const rig = this.rigRepo.getRig(opts.rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", error: "Target rig not found" };
    }

    const node = rig.nodes.find((candidate) => candidate.logicalId === opts.logicalId);
    if (!node) {
      return { ok: false, code: "node_not_found", error: `Logical ID '${opts.logicalId}' does not exist in rig` };
    }

    const pending = pendingSeatRenameError(this.db, node.id);
    if (pending) return { ok: false, code: pending.code, error: pending.message };
    const existingBinding = this.sessionRegistry.getBindingForNode(node.id);
    if (existingBinding) {
      return { ok: false, code: "already_bound", error: `Logical ID '${opts.logicalId}' is already bound` };
    }

    if (opts.runtime && node.runtime && opts.runtime !== node.runtime) {
      return {
        ok: false,
        code: "runtime_mismatch",
        error: `Logical ID '${opts.logicalId}' expects runtime '${node.runtime}', but attach-self declared '${opts.runtime}'`,
      };
    }

    return this.attachExistingNode({
      rigId: opts.rigId,
      rigName: rig.rig.name,
      nodeId: node.id,
      logicalId: node.logicalId,
      runtime: node.runtime ?? opts.runtime,
      cwd: node.cwd ?? opts.cwd,
      displayName: opts.displayName,
      context: this.resolveContext(node.id, node.logicalId, rig.rig.name, opts.displayName, opts.context),
    });
  }

  async attachToPod(opts: AttachToPodOptions): Promise<SelfAttachResult> {
    const serverFailure = this.checkTmuxServer(opts.context);
    if (serverFailure) return serverFailure;
    const rig = this.rigRepo.getRig(opts.rigId);
    if (!rig) {
      return { ok: false, code: "rig_not_found", error: "Target rig not found" };
    }

    const pod = this.podRepo.getPodByNamespace(opts.rigId, opts.podNamespace);
    if (!pod) {
      return { ok: false, code: "pod_not_found", error: `Pod namespace '${opts.podNamespace}' not found in rig` };
    }

    const memberName = opts.memberName.trim();
    if (!memberName) {
      return { ok: false, code: "invalid_member_name", error: "memberName is required" };
    }

    const runtime = opts.runtime.trim();
    if (!runtime) {
      return { ok: false, code: "runtime_required", error: "runtime is required when creating a new pod member" };
    }

    const logicalId = `${pod.namespace}.${memberName}`;
    if (rig.nodes.some((candidate) => candidate.logicalId === logicalId)) {
      return { ok: false, code: "duplicate_logical_id", error: `Logical ID '${logicalId}' already exists in rig` };
    }

    const attachTx = this.db.transaction(() => {
      const node = this.rigRepo.addNode(opts.rigId, logicalId, {
        runtime,
        cwd: opts.cwd,
        podId: pod.id,
      });
      const attached = this.attachExistingNodeWithinTransaction({
        rigId: opts.rigId,
        nodeId: node.id,
        logicalId,
        displayName: opts.displayName,
        context: this.resolveContext(node.id, logicalId, rig.rig.name, opts.displayName, opts.context),
      });
      return attached;
    });

    try {
      const result = attachTx();
      this.maybeProvisionContextCollector(result.nodeId, opts.runtime, opts.cwd, result.sessionName, result.attachmentType);
      await this.maybeStartTranscriptCapture(rig.rig.name, result.sessionName, result.attachmentType);
      this.eventBus.notifySubscribers(result.event);
      return this.toSuccess(result.nodeId, result.logicalId, result.sessionId, result.sessionName, result.attachmentType, runtime);
    } catch (error) {
      if (error instanceof SeatRenamePendingError) return { ok: false, code: error.code, error: error.message };
      if (error instanceof SessionAddressConflict) return { ok: false, code: "address_conflict", error: error.message };
      return { ok: false, code: "duplicate_logical_id", error: (error as Error).message };
    }
  }

  private checkTmuxServer(context?: SelfAttachContext): SelfAttachResult | undefined {
    const expected = this.tmuxServer?.socketPath;
    if (this.tmuxServer?.mode !== "isolated" || !expected || context?.attachmentType !== "tmux") return;
    const canonical = (file: string) => { try { return realpathSync(file); } catch { return resolve(file); } };
    if (context.tmuxSocketPath && canonical(context.tmuxSocketPath) === canonical(expected)) return;
    return { ok: false, code: "tmux_server_mismatch", error: context.tmuxSocketPath
      ? "This shell uses a different tmux server. Open a shell on the server reported by rig terminal status before attaching it."
      : "This instance uses an isolated tmux server. Update the CLI so attach --self can report this shell's socket." };
  }

  private async attachExistingNode(args: {
    rigId: string;
    rigName: string;
    nodeId: string;
    logicalId: string;
    runtime?: string | null;
    cwd?: string | null;
    displayName?: string;
    context: SelfAttachContext;
  }): Promise<SelfAttachResult> {
    const attachTx = this.db.transaction(() =>
      this.attachExistingNodeWithinTransaction({
        rigId: args.rigId,
        nodeId: args.nodeId,
        logicalId: args.logicalId,
        displayName: args.displayName,
        context: args.context,
      })
    );

    try {
      const result = attachTx();
      return this.finalizeAttach(args.rigName, result, args.runtime, args.cwd);
    } catch (error) {
      if (error instanceof SeatRenamePendingError) return { ok: false, code: error.code, error: error.message };
      if (error instanceof SessionAddressConflict) return { ok: false, code: "address_conflict", error: error.message };
      return { ok: false, code: "already_bound", error: (error as Error).message };
    }
  }

  private async finalizeAttach(
    rigName: string,
    result: {
      nodeId: string;
      logicalId: string;
      sessionId: string;
      sessionName: string;
      attachmentType: "tmux" | "external_cli";
      event: PersistedEvent;
    },
    runtime?: string | null,
    cwd?: string | null,
  ): Promise<SelfAttachResult> {
    try {
      if (runtime === "omp-tui" && result.attachmentType === "tmux") {
        // The attachment already committed. Readiness retries this read-only verification if the pane is unavailable.
        await this.verifyOmpAdoptedStorage?.(result.sessionName).catch(() => {});
      }
      this.maybeProvisionContextCollector(result.nodeId, runtime, cwd, result.sessionName, result.attachmentType);
      await this.maybeStartTranscriptCapture(rigName, result.sessionName, result.attachmentType);
      this.eventBus.notifySubscribers(result.event);
      return this.toSuccess(result.nodeId, result.logicalId, result.sessionId, result.sessionName, result.attachmentType, runtime);
    } catch (error) {
      if (error instanceof SeatRenamePendingError) return { ok: false, code: error.code, error: error.message };
      if (error instanceof SessionAddressConflict) return { ok: false, code: "address_conflict", error: error.message };
      return { ok: false, code: "already_bound", error: (error as Error).message };
    }
  }

  private attachExistingNodeWithinTransaction(args: {
    rigId: string;
    nodeId: string;
    logicalId: string;
    displayName?: string;
    context: SelfAttachContext;
  }): {
    nodeId: string;
    logicalId: string;
    sessionId: string;
    sessionName: string;
    attachmentType: "tmux" | "external_cli";
    event: PersistedEvent;
  } {
    const sessionName = args.context.attachmentType === "tmux"
      ? args.context.tmuxSession
      : args.context.sessionName ?? `unknown-${args.nodeId.slice(-6)}`;

    this.sessionRegistry.assertAddressAvailable(args.nodeId, sessionName, args.context.attachmentType === "tmux");
    if (args.context.attachmentType === "tmux" && args.displayName?.trim()) {
      this.db.prepare("UPDATE nodes SET label=? WHERE id=?").run(args.displayName.trim(), args.nodeId);
    }
    this.sessionRegistry.updateBinding(args.nodeId, args.context.attachmentType === "tmux"
      ? {
          attachmentType: "tmux",
          tmuxSession: args.context.tmuxSession,
          tmuxWindow: args.context.tmuxWindow,
          tmuxPane: args.context.tmuxPane,
        }
      : {
          attachmentType: "external_cli",
          externalSessionName: sessionName,
        });
    const session = this.sessionRegistry.registerClaimedSession(args.nodeId, sessionName);
    const event = this.eventBus.persistWithinTransaction({
      type: "binding.updated",
      rigId: args.rigId,
      nodeId: args.nodeId,
    });

    return {
      nodeId: args.nodeId,
      logicalId: args.logicalId,
      sessionId: session.id,
      sessionName,
      attachmentType: args.context.attachmentType,
      event,
    };
  }

  private resolveContext(
    nodeId: string,
    logicalId: string,
    rigName: string,
    displayName?: string,
    context?: SelfAttachContext,
  ): SelfAttachContext {
    if (context?.attachmentType === "tmux") {
      return context;
    }
    const explicit = context?.attachmentType === "external_cli" ? context.sessionName?.trim() : displayName?.trim();
    let sessionName = `${logicalId.replace(/\./g, "-")}@${rigName}`;
    if (explicit) {
      // Release keeps history; an ordinary re-attach is not an identity repair.
      const savedName = this.db.prepare("SELECT 1 FROM sessions WHERE node_id=? AND session_name=? LIMIT 1")
        .get(nodeId, explicit);
      sessionName = explicit.includes("@") || savedName ? explicit : `${explicit}@${rigName}`;
    }
    return {
      attachmentType: "external_cli",
      sessionName,
    };
  }

  private async maybeStartTranscriptCapture(
    rigName: string,
    sessionName: string,
    attachmentType: "tmux" | "external_cli",
  ): Promise<void> {
    if (attachmentType !== "tmux") return;
    await startTmuxTranscriptCapture(this.tmuxAdapter, this.transcriptStore, rigName, sessionName);
  }

  private maybeProvisionContextCollector(
    nodeId: string,
    runtime: string | null | undefined,
    cwd: string | null | undefined,
    sessionName: string,
    attachmentType: "tmux" | "external_cli",
  ): void {
    if (attachmentType !== "tmux" || runtime !== "claude-code") return;
    try {
      this.claudeContextProvisioner?.ensureContextCollector({
        nodeId,
        cwd: cwd ?? undefined,
        tmuxSession: sessionName,
      });
    } catch { /* best-effort */ }
  }

  private toSuccess(
    nodeId: string,
    logicalId: string,
    sessionId: string,
    sessionName: string,
    attachmentType: "tmux" | "external_cli",
    runtime?: string | null,
  ): SelfAttachSuccess {
    // OPR.0.4.3.28 B3 — echo the activity env so the caller's shell (and any
    // agent it starts) produces activity signal: OPENRIG_RUNTIME is required by
    // the relay to build a payload; url+token let it reach the ingest endpoint
    // directly (file-discovery is the fallback when they are absent).
    const senderAddress = attachmentType === "tmux"
      ? this.sessionRegistry.resolveAddress(sessionName)?.senderAddress ?? sessionName : sessionName;
    const env: SelfAttachSuccess["env"] = {
      OPENRIG_NODE_ID: nodeId,
      OPENRIG_SESSION_NAME: senderAddress,
    };
    if (runtime) env.OPENRIG_RUNTIME = runtime;
    if (this.activityEnv.url) env.OPENRIG_URL = this.activityEnv.url;
    if (this.activityEnv.token) env.OPENRIG_ACTIVITY_HOOK_TOKEN = this.activityEnv.token;
    return {
      ok: true,
      nodeId,
      logicalId,
      sessionId,
      sessionName,
      senderAddress,
      attachmentType,
      env,
    };
  }
}
