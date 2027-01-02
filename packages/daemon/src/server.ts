import { html } from "hono/html";
import * as appSkillsModule from "./domain/studio-app-skills.js";
import * as appAgentModule from "./domain/studio-app-agent.js";
import { studioEntryLocation } from "./domain/studio-startup.js";
import { fromThisComputer, fromLocalClient, canonicalSenderSession, SENDER_IDENTITY_HEADER } from "./routes/require-sender-identity.js";
import { OCCUPANT_GENERATION_HEADER, runtimeSwitchCustodyRefusal } from "./routes/runtime-switch-custody.js";
import { bodyLimit } from "hono/body-limit";
import type { ServeConfigState, ServedOrigins } from "./domain/studio-origins.js";
import { hookBridgeRoutes } from "./routes/hook-bridge.js";
import type { RunnerChannel } from "./domain/runner-channel.js";
import { CoreAppJob } from "./domain/core-app-job.js";
import { MissionControlActionLog } from "./domain/mission-control/mission-control-action-log.js";
import { coreAppRoutes } from "./routes/core-app.js";
import { CoreAppAccess } from "./domain/core-app-access.js";
import { EnvironmentLifecycle } from "./domain/environment-lifecycle.js";
import { EnvironmentPlatform, type EnvironmentDriver } from "./domain/environment-platform.js";
import { OpenShellDriver } from "./adapters/openshell-driver.js";
import { environmentRoutes } from "./routes/environments.js";
import { healthDiagnosisRoutes } from "./routes/health-diagnosis.js";
import type { HealthDiagnosisService } from "./domain/health-diagnosis.js";
import type { HealthPolicyStore } from "./domain/health-policy.js";
import type { HealthCheckpointSource } from "./domain/health-checkpoints.js";
import { Hono } from "hono";
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { stampFields } from "./build-info.js";
import type { RigRepository } from "./domain/rig-repository.js";
import type { SessionRegistry } from "./domain/session-registry.js";
import type { DaemonLifecycleStore } from "./domain/daemon-lifecycle-store.js";
import type { EventBus } from "./domain/event-bus.js";
import type { NodeLauncher } from "./domain/node-launcher.js";
import type { TmuxOptionDefaultsApplier } from "./domain/tmux-option-defaults.js";
import type { TmuxAdapter } from "./adapters/tmux.js";
import type { CmuxAdapter } from "./adapters/cmux.js";
import type { SnapshotCapture } from "./domain/snapshot-capture.js";
import type { SnapshotRepository } from "./domain/snapshot-repository.js";
import type { RestoreOrchestrator } from "./domain/restore-orchestrator.js";
import type { RigSpecExporter } from "./domain/rigspec-exporter.js";
import type { RigSpecPreflight } from "./domain/rigspec-preflight.js";
import type { RigInstantiator, PodRigInstantiator } from "./domain/rigspec-instantiator.js";
import type { PodBundleSourceResolver } from "./domain/bundle-source-resolver.js";
import type { PackageRepository } from "./domain/package-repository.js";
import type { InstallRepository } from "./domain/install-repository.js";
import type { InstallEngine } from "./domain/install-engine.js";
import type { InstallVerifier } from "./domain/install-verifier.js";
import type { BootstrapOrchestrator } from "./domain/bootstrap-orchestrator.js";
import type { BootstrapRepository } from "./domain/bootstrap-repository.js";
import type { DiscoveryCoordinator } from "./domain/discovery-coordinator.js";
import type { DiscoveryRepository } from "./domain/discovery-repository.js";
import type { ClaimService } from "./domain/claim-service.js";
import type { SelfAttachService } from "./domain/self-attach-service.js";
import { rigsRoutes } from "./routes/rigs.js";
import { rigDeliveryDrainRoutes } from "./routes/rig-delivery-drain.js";
import { OPERATION_CONTRACT, OPERATION_KINDS } from "./domain/operation-correlation.js";
import { teamOperationsCapabilities } from "./domain/team-operations.js";
import { MEMBER_CONNECTION_CONTRACT, ROUTE_DECLARATIONS } from "./domain/connection-contract.js";
import { resolveMemberConnection } from "./domain/member-connection.js";
import { sessionsRoutes, nodesRoutes, sessionAdminRoutes } from "./routes/sessions.js";
import { adaptersRoutes } from "./routes/adapters.js";
import { eventsRoute } from "./routes/events.js";
import { snapshotsRoutes, restoreRoutes } from "./routes/snapshots.js";
import { handleExportYaml, handleExportJson, rigspecImportRoutes } from "./routes/rigspec.js";
import { packagesRoutes } from "./routes/packages.js";
import { bootstrapRoutes } from "./routes/bootstrap.js";
import { discoveryRoutes } from "./routes/discovery.js";
import { bundleRoutes } from "./routes/bundles.js";
import { restoreCheckRoutes } from "./routes/restore-check.js";
import { crashCartRoutes } from "./routes/crash-cart.js";
import { agentsRoutes } from "./routes/agents.js";
import { psRoutes } from "./routes/ps.js";
import type { PsProjectionService } from "./domain/ps-projection.js";
import type { UpCommandRouter } from "./domain/up-command-router.js";
import type { RigTeardownOrchestrator } from "./domain/rig-teardown.js";
import { upRoutes } from "./routes/up.js";
import { infoRoutes } from "./routes/info.js";
import { downRoutes } from "./routes/down.js";
import { routingDependenciesRoutes } from "./routes/routing-dependencies.js";
import { kernelStatusRoutes } from "./routes/kernel-status.js";
import { startupRoutes } from "./routes/startup.js";
import type { TranscriptStore } from "./domain/transcript-store.js";
import type { SessionTransport } from "./domain/session-transport.js";
import type { AgentActivityStore } from "./domain/agent-activity-store.js";
import { transcriptRoutes } from "./routes/transcripts.js";
import { transportRoutes } from "./routes/transport.js";
import { compactionRoutes } from "./routes/compaction.js";
import type { ClaudeCompactionEnforcer } from "./domain/claude-compaction-enforcer.js";
import { activityRoutes, guestActivityRoutes } from "./routes/activity.js";
import { askRoutes } from "./routes/ask.js";
import { wakeResolveRoutes } from "./routes/wake-resolve.js";
import type { AskService } from "./domain/ask-service.js";
import type { WakeResolveService } from "./domain/wake-resolve-service.js";
import { specReviewRoutes } from "./routes/spec-review.js";
import { specLibraryRoutes } from "./routes/spec-library.js";
// Phase 3a slice 3.3 — plugin discovery routes (read-only).
// SC-29 EXCEPTION #8 verbatim: see packages/daemon/src/routes/plugins.ts
// header for full declaration.
import { pluginsRoutes } from "./routes/plugins.js";
import type { PluginDiscoveryService } from "./domain/plugin-discovery-service.js";
// Slice 28 Checkpoint C-3 — skill-library discovery routes (read-only).
// SC-29 EXCEPTION #11 cumulative; full declaration in routes/plugins.ts header.
import { skillsRoutes } from "./routes/skills.js";
import type { SkillLibraryDiscoveryService } from "./domain/skill-library-discovery.js";
import { configRoutes } from "./routes/config.js";
import { hostsRoutes } from "./routes/hosts.js";
import { networkRoutes } from "./routes/network.js";
import { networkMessagesRoutes } from "./routes/network-messages.js";
import { networkRequestsRoutes } from "./routes/network-requests.js";
import { hostReadThrough } from "./domain/hosts/read-through.js";
import { loadHostRegistry } from "./domain/hosts/hosts-registry-reader.js";
import { jsonBodyErrorHandler, trackJsonBodyParseErrors } from "./middleware/json-body-error.js";
import { getSelfHostId, getSelfHostIdSource } from "./domain/hosts/fanout-contract.js";
import { contextPacksRoutes } from "./routes/context-packs.js";
import { contextCheckRoutes } from "./routes/context-check.js";
import { agentImagesRoutes } from "./routes/agent-images.js";
import { communityHarnessesRoutes } from "./routes/community-harnesses.js";
import type { SpecReviewService } from "./domain/spec-review-service.js";
import type { SpecLibraryService } from "./domain/spec-library-service.js";
import type { ChatRepository } from "./domain/chat-repository.js";
import { whoamiRoutes } from "./routes/whoami.js";
import { providerRoutes } from "./routes/provider.js";
import type { ProviderService } from "./domain/provider/provider-service.js";
import type { WhoamiService } from "./domain/whoami-service.js";
import { PermissionDriftObserver, type PermissionDriftReader } from "./domain/permission-drift-observer.js";
import { chatRoutes } from "./routes/chat.js";
import { streamRoutes } from "./routes/stream.js";
import { queueRoutes } from "./routes/queue.js";
import { workspaceRoutes } from "./routes/workspace.js";
import { projectsRoutes } from "./routes/projects.js";
import { viewsRoutes } from "./routes/views.js";
import { watchdogRoutes } from "./routes/watchdog.js";
import { workflowRoutes } from "./routes/workflow.js";
import { missionControlRoutes } from "./routes/mission-control.js";
import { queueTransferRoutes } from "./routes/queue-transfer.js";
import { slicesRoutes } from "./routes/slices.js";
import { reviewRoutes } from "./routes/review.js";
import { rigModeRoutes } from "./routes/rig-mode.js";
import { missionsRoutes } from "./routes/missions.js";
import { rigCmuxRoutes } from "./routes/rig-cmux.js";
import { terminalRoutes, rigTerminalRoutes } from "./routes/terminal.js";
import { CmuxLayoutService } from "./domain/cmux-layout-service.js";
import { getNodeInventory } from "./domain/node-inventory.js";
import { filesRoutes } from "./routes/files.js";
import { progressRoutes } from "./routes/progress.js";
import { scopeAuditRoutes } from "./routes/scope-audit.js";
import { scopesRoutes } from "./routes/scopes.js";
import { telemetryRoutes } from "./routes/telemetry.js";
import { proofRoutes } from "./routes/proof.js";
import { scopeApproveRoutes } from "./routes/scope-approve.js";
import { registerTerminalWs } from "./routes/terminal-ws.js";
import { closeWebSocketServer } from "./daemon-shutdown.js";
import { createNodeWebSocket } from "@hono/node-ws";
import { ReverseChannelHub, reverseChannelContext, registerReverseChannelRoute } from "./domain/hosts/reverse-channel.js";
import { ReverseAttempts, registerAttemptRoutes } from "./domain/hosts/reverse-attempt.js";
import { createLinkToken, HomeDialer, reverseEntrance } from "./domain/hosts/home-dialer.js";
import { authBearerTokenMiddleware } from "./middleware/auth-bearer-token.js";
import { execRunRoutes } from "./routes/exec-runs.js";
import { ExecRunEvents } from "./domain/exec-run-events.js";
import { steeringRoutes } from "./routes/steering.js";
import { healthSummaryRoutes } from "./routes/health-summary.js";
import { attentionRoutes } from "./routes/attention.js";
import { healthRoutes } from "./routes/health.js";
import { gatewayRoutes } from "./routes/gateway.js";
import type { StreamStore } from "./domain/stream-store.js";
import { createSlowOpRequestMiddleware, type SlowOperationInstrumentation } from "./domain/slow-op-recorder.js";
import { createMutationTraceMiddleware, type MutationTraceSink } from "./domain/mutation-trace.js";
import type { QueueRepository } from "./domain/queue-repository.js";
import type { InboxHandler } from "./domain/inbox-handler.js";
import type { OutboxHandler } from "./domain/outbox-handler.js";
import type { ProjectClassifier } from "./domain/project-classifier.js";
import type { ClassifierLeaseManager } from "./domain/classifier-lease-manager.js";
import type { ClassificationAttemptLedger } from "./domain/classification-attempts.js";
import type { ViewProjector } from "./domain/view-projector.js";
import type { WatchdogJobsRepository } from "./domain/watchdog-jobs-repository.js";
import type { WatchdogHistoryLog } from "./domain/watchdog-history-log.js";
import type { WatchdogPolicyEngine } from "./domain/watchdog-policy-engine.js";
import type { WatchdogScheduler } from "./domain/watchdog-scheduler.js";
import type { WorkflowRuntime } from "./domain/workflow-runtime.js";
import { envRoutes } from "./routes/env.js";
import type { RigLifecycleService } from "./domain/rig-lifecycle-service.js";
import { seatRoutes } from "./routes/seat.js";
import { mcpToolCallRoutes } from "./routes/mcp-tool-calls.js";
import { createRouteTimingMiddleware } from "./domain/route-timing-recorder.js";
import { browserBoundary, type BrowserBoundaryOptions } from "./middleware/browser-boundary.js";

/**
 * A browser-boundary allowlist, read once as the server is made: the environment variable whenever it is set (even to "", which
 * clears it), otherwise the saved daemon.allowed_* setting. A change to either applies at the next daemon start.
 */
export function bootAllowList(envName: string, key: "daemon.allowed_hosts" | "daemon.allowed_origins",
  store?: { resolveOne(key: "daemon.allowed_hosts" | "daemon.allowed_origins"): { value: unknown } }): string | undefined {
  if (process.env[envName] !== undefined) return process.env[envName];
  try {
    const v = store?.resolveOne(key).value;
    return typeof v === "string" && v ? v : undefined;
  } catch (error) {
    // Said once at start: without it a name the saved list allows would be refused as untrusted with nothing to explain why.
    console.warn(`[openrig] ${key} couldn't be read (${error instanceof Error ? error.message : String(error)}); starting without its saved list`);
    return undefined;
  }
}

export interface AppDeps {
  runnerChannel?: RunnerChannel;
  /** #5208: Codex's own list of the hooks a session started now would find, for the seats that declare tool hooks. */
  codexHookList?: import("./domain/codex-tool-hook-status.js").CodexToolHookStatusInput["listHooks"];
  /** The Codex home each running process was started with. */
  codexRunningHomes?: (pids: number[]) => Promise<ReadonlyMap<number, string>>;
  environmentDriver?: EnvironmentDriver;
  environmentArtifactRoot?: string;
  environmentStateRoot?: string;
  /** Boot-time DB context observations, not a live exclusion guarantee. */
  databaseWarnings?: string[];
  proofSourceWatch?: import("./domain/proof/source-watch.js").ProofSourceWatch;
  /** S20 — effective bind plan for the health surface (absent = legacy body). */
  bindPlan?: { mode: "explicit" | "default"; hosts: string[]; tailscaleDetected: boolean; ignoredRoutingHost?: string };
  /** Main daemon HTTP sockets actually bound, independent of the startup bind plan. */
  boundListeners?: () => Array<{ address: string; port: number }>;
  /** The machine's side of a reverse link: dials its home once this daemon listens (index.ts starts it). Set by createApp. */
  homeDialer?: HomeDialer;
  /** How the stuck sweep's check of `host:` blockers reaches other hosts, reverse hosts included. Set by createApp. */
  remoteHostReads?: import("./domain/remote-blocker.js").RemoteHostReads;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  /** P7 — daemon lifecycle record store + this boot's epoch (heartbeat + clean-shutdown). */
  daemonLifecycleStore: DaemonLifecycleStore;
  daemonBootEpoch: string;
  eventBus: EventBus;
  nodeLauncher: NodeLauncher;
  /** Seat-scoped explicit fresh launch composes the same startup owner as rig launch. */
  startupOrchestrator?: import("./domain/startup-orchestrator.js").StartupOrchestrator;
  /** Arms a seat's continuity notice for the occupant a fresh launch just started (the restore path has its own copy of this dep). */
  armSeatContinuity?: (rigId: string, nodeId: string) => Promise<string | null>;
  tmuxAdapter: TmuxAdapter;
  /** Shared process census used by startup observations and native lineage checks. */
  listProcesses?: import("./domain/native-process-lineage.js").NativeProcessLister;
  /** OPR.0.4.6.02 S1 — the shared tmux option-defaults applier, exposed to
   *  the seat-handover route so a fresh successor gets launch-only defaults. */
  tmuxOptionDefaults?: TmuxOptionDefaultsApplier;
  cmuxAdapter: CmuxAdapter;
  snapshotCapture: SnapshotCapture;
  snapshotRepo: SnapshotRepository;
  /** Slice-04 OPR.0.5.0.4: the provider read-model/precheck/switch service. Routes 503 honestly if absent. */
  providerService?: ProviderService;
  restoreOrchestrator: RestoreOrchestrator;
  // OPR.0.4.3.20 FR-4 — for refresh-before-serialize on the manual snapshot route.
  resumeMetadataRefresher?: import("./domain/resume-metadata-refresher.js").ResumeMetadataRefresher;
  rigSpecExporter: RigSpecExporter;
  rigSpecPreflight: RigSpecPreflight;
  rigInstantiator: RigInstantiator;
  packageRepo: PackageRepository;
  installRepo: InstallRepository;
  installEngine: InstallEngine;
  installVerifier: InstallVerifier;
  bootstrapOrchestrator: BootstrapOrchestrator;
  bootstrapRepo: BootstrapRepository;
  discoveryCoordinator: DiscoveryCoordinator;
  discoveryRepo: DiscoveryRepository;
  claimService: ClaimService;
  selfAttachService?: SelfAttachService;
  rigExpansionService?: import("./domain/rig-expansion-service.js").RigExpansionService;
  rigLifecycleService?: RigLifecycleService;
  /**
   * Slice 15 — Seat-activity service (terminal-active primitive). The
   * daemon owns one instance and wires it into PsProjectionService and
   * the per-node enrichment. Optional so existing test harnesses that
   * construct AppDeps directly don't need to provide one.
   */
  seatActivityService?: import("./domain/seat-activity-service.js").SeatActivityService;
  /** 5b82324b — the structural pane-activity cache; feeds attachAgentActivity so ACTIVITY is real. */
  seatStructuralActivityService?: import("./domain/seat-structural-activity-service.js").SeatStructuralActivityService;
  /** OPR.0.4.3.19 — periodic liveness identity reconciler (started post-bind). */
  seatIdentityReconciler?: import("./domain/seat-identity-reconciler.js").SeatIdentityReconciler;
  psProjectionService: PsProjectionService;
  upRouter: UpCommandRouter;
  teardownOrchestrator: RigTeardownOrchestrator;
  podInstantiator: PodRigInstantiator;
  podBundleSourceResolver: PodBundleSourceResolver | null;
  runtimeAdapters?: Record<string, import("./domain/runtime-adapter.js").RuntimeAdapter>;
  transcriptStore?: TranscriptStore;
  sessionTransport?: SessionTransport;
  askService?: AskService;
  wakeResolveService?: WakeResolveService;
  chatRepo?: ChatRepository;
  streamStore?: StreamStore;
  streamIntakeCoordinator?: import("./domain/stream-intake.js").StreamIntakeCoordinator;
  slowOpRecorder?: SlowOperationInstrumentation;
  /** Edge trace of state-changing requests through the diagnostics path; absent = off. */
  mutationTrace?: MutationTraceSink;
  requestPhaseObserver?: import("./domain/request-phase-observer.js").RequestPhaseObserver;
  queueRepo?: QueueRepository;
  /** S02 — the standing stuck sweep's observable heartbeat (ADDITIVE on healthz;
   *  absent = legacy body). Set by the index.ts scheduler when the loop starts. */
  stuckSweepStatus?: import("./domain/queue-stuck-sweep.js").StuckSweepStatus;
  /** S01 — the wake-or-escalate ladder's heartbeat + open-escalations count (ADDITIVE on
   *  healthz; absent = legacy body). Part of the operator rung's stated delivery floor. */
  wakeLadderStatus?: import("./domain/queue-wake-ladder.js").WakeLadderStatus;
  /** #3315 — whether the daemon reaches its tmux server(s), a separate axis from the daemon being up: healthz keeps
   *  `status: "ok"` and adds `terminals` (ADDITIVE; absent = legacy body). */
  terminalReachability?: import("./domain/terminal-server-reachability.js").TerminalServerReachability;
  inboxHandler?: InboxHandler;
  outboxHandler?: OutboxHandler;
  /** Wake on a send: keeps a send to a standby seat and wakes the seat (standby-send.ts). */
  standbySends?: import("./domain/standby-send.js").StandbySends;
  shadowCapture?: import("./domain/shadow-capture.js").ShadowCapture;
  shadowCaptureError?: string;
  projectClassifier?: ProjectClassifier;
  classifierLeaseManager?: ClassifierLeaseManager;
  /** What OpenRig wrote to a Codex config, for the person's conversation's next handover or close (routes/queue.ts). */
  codexConfigChanges?: import("./domain/codex-config-changes.js").CodexConfigChanges;
  /** 0.6.0 S02 P1: durable classification attempt ledger. */
  classificationAttemptLedger?: ClassificationAttemptLedger;
  viewProjector?: ViewProjector;
  watchdogJobsRepo?: WatchdogJobsRepository;
  watchdogHistoryLog?: WatchdogHistoryLog;
  watchdogPolicyEngine?: WatchdogPolicyEngine;
  watchdogScheduler?: WatchdogScheduler;
  seatReaper?: import("./domain/seat-reaper-service.js").SeatReaperService;
  /** #2940: relaunches a keep_alive seat that falls while the daemon runs. Started after the listener binds; stopped first. */
  keepAliveSupervisor?: import("./domain/keep-alive-supervisor.js").KeepAliveSupervisor;
  /** The outbound network connector (`rig network`); started after the listener binds. */
  networkConnector?: import("./domain/network/network-connector.js").NetworkConnectorService;
  /** The fleet inventory export to enrolled accounts; made after the app (it reads this daemon's routes), started with the
   *  connector. */
  fleetInventory?: import("./domain/network/fleet-inventory.js").FleetInventoryExporter;
  /** B8 / slice-07 A3 — the model-divergence monitor (effective-vs-pinned, four-channel proclaim). */
  modelDivergenceMonitor?: import("./domain/model-divergence/model-divergence-monitor.js").ModelDivergenceMonitor;
  savedSettingsHealth?: import("./domain/saved-settings-health.js").SavedSettingsHealthSource;
  /** S10 — the in-daemon gateway subsystem (amended M1 §3: in-process, no second deployable).
   *  Optional so test harnesses constructing AppDeps directly need not provide one; the health
   *  route reports honestly when absent. */
  gatewaySubsystem?: import("./domain/gateway/gateway-subsystem.js").GatewaySubsystem;
  /** Concrete local relay inbound handler (`POST /api/gateway/relay/inbound`). */
  relayInboundHandler?: import("./domain/gateway/relay-inbound.js").RelayInboundHandler;
  periodicSnapshotScheduler?: import("./domain/periodic-snapshot-scheduler.js").PeriodicSnapshotScheduler;
  workflowRuntime?: WorkflowRuntime;
  /**
   * Absolute path to the daemon's bundled built-in workflow-specs
   * directory. Used by `GET /api/workflow/specs` to
   * compute the per-row `isBuiltIn` flag (source_path under this dir
   * → built-in; otherwise → operator-authored). Optional: when unset,
   * the route returns isBuiltIn=false for every spec (graceful — the
   * surface still works, just without the indicator).
   */
  workflowBuiltinSpecsDir?: string;
  /** Slice 11 (workflow-spec-folder-discovery) — workspace workflows
   *  folder absolute path (typically `<workspace.specs_root>/workflows`).
   *  When set, GET /api/specs/library opportunistically scans this dir
   *  on each list request and surfaces valid + diagnostic rows. Unset
   *  → no folder scan (cache-only behavior). */
  workflowsFolderDir?: string;
  /** Slice 11 — WorkflowSpecCache instance for the folder scanner to
   *  read-through valid YAML and writeDiagnostic for invalid YAML.
   *  Same singleton as workflowRuntime.specCache. */
  workflowSpecCache?: import("./domain/workflow-spec-cache.js").WorkflowSpecCache;
  missionControlReadLayer?: import("./domain/mission-control/mission-control-read-layer.js").MissionControlReadLayer;
  missionControlWriteContract?: import("./domain/mission-control/mission-control-write-contract.js").MissionControlWriteContract;
  missionControlActionLog?: import("./domain/mission-control/mission-control-action-log.js").MissionControlActionLog;
  missionControlFleetCliCapability?: import("./domain/mission-control/mission-control-fleet-cli-capability.js").MissionControlFleetCliCapability;
  // Slice Story View v0 — slice indexer + per-tab projector. Both
  // optional: when slicesRoot is unset, the routes return a clear
  // "slices_root_not_configured" 503 so the UI can surface a setup hint.
  sliceIndexer?: import("./domain/slices/slice-indexer.js").SliceIndexer;
  reviewGatherer?: import("./domain/review/gather.js").ReviewGatherer;
  // OPR.0.4.6.02 C3 — the terminal-provider-ride composer (herdr/cmux views).
  terminalService?: import("./domain/terminal/terminal-service.js").TerminalService;
  rexStatusRelay?: import("./domain/terminal/rex-agent-status.js").RexAgentStatusRelay;
  sliceDetailProjector?: import("./domain/slices/slice-detail-projector.js").SliceDetailProjector;
  /** User Settings v0 — daemon-side settings store (env > file > default). */
  settingsStore?: import("./domain/user-settings/settings-store.js").SettingsStore;
  /** Preview Terminal v0 (PL-018) — per-session rate limiter for /preview. */
  previewRateLimiter?: import("./domain/preview/preview-rate-limiter.js").PreviewRateLimiter<{
    content: string;
    lines: number;
    sessionName: string;
    capturedAt: string;
  }>;
  /** UI Enhancement Pack v0 — file allowlist + browser routes (item 3). */
  filesAllowlist?: import("./domain/files/path-safety.js").AllowlistRoot[];
  /** UI Enhancement Pack v0 — atomic write service (item 4). */
  fileWriteService?: import("./domain/files/file-write-service.js").FileWriteService | null;
  /** The local Studio Files service (`files.studio_socket`): the roots it serves are saved and versioned through it. */
  studioFiles?: import("./domain/files/studio-files.js").StudioFilesClient | null;
  /** UI Enhancement Pack v0 — workspace PROGRESS.md indexer (item 1B). */
  progressIndexer?: import("./domain/progress/progress-indexer.js").ProgressIndexer;
  /** Operator Surface Reconciliation v0 — steering composer (item 1). */
  steeringComposer?: import("./domain/steering/steering-composer.js").SteeringComposer;
  missionControlAuditBrowse?: import("./domain/mission-control/audit-browse.js").MissionControlAuditBrowse;
  missionControlNotificationDispatcher?: import("./domain/mission-control/notification-dispatcher.js").MissionControlNotificationDispatcher;
  /**
   * PL-005 Phase B: bearer token (or null for loopback-only mode).
   * The mission-control routes use this to wire the
   * authBearerTokenMiddleware on write verbs.
   */
  missionControlBearerToken?: string | null;
  terminalBearerToken?: string | null;
  enableNodeWebSocket?: boolean;
  /** `ui.enabled`: serve the web UI pages and assets. Off unless true; terminal API routes are independent. */
  webUiEnabled?: boolean;
  /** Managed local Studio is a separate browser origin; API routes stay on this daemon. */
  studioEntry?: { state: "starting" | "ready" | "failed" | "stopping"; url?: string; notice?: string; reason?: string; command?: string;
    /** Ready only: the running UI's loopback address, which a sign-in door forwards to; `url` stays where a person opens Studio. */
    upstream?: string;
    /** Ready only: "door" when a sign-in door's settings composed it (studio.environment_file), else "local"; and the launched Apps version. */
    mode?: "local" | "door"; apps?: { version: string | null } };
  /** The key this daemon gave its Studio at start (studio-local-composition.ts daemonKey): an agent's drive, focus and annotations go
   *  to Studio with it. Absent: none are carried. */
  studioDaemonKey?: string;
  /** What Core last learned about the owner's Tailscale Serve config for Studio (studio-origins.ts serveWatch); health shows it. */
  studioServeConfig?: () => ServeConfigState | undefined;
  /** Addresses already used by the running Studio; health exposes only its UI, never preview slots. */
  studioServed?: () => ServedOrigins;
  disableStudioExtension?: (kind: "app" | "provider", id: string) => Promise<{ archived: string; ready: boolean; url?: string }>;
  /** The apps the installed Studio release ships, each on or off (domain/studio-enable-app.ts); null with no installed release. */
  shippedStudioApps?: () => import("./domain/studio-enable-app.js").ShippedApp[] | null;
  /** Turn on an app the Studio ships (domain/studio-enable-app.ts): resolves once it's checked (rejects on a refusal: nothing changed) with
   *  the app and `done`, the Studio's restart with it on, and the runtime's report on it. */
  enableStudioApp?: (id: string) => Promise<{ app: import("./domain/studio-enable-app.js").ShippedApp; done: Promise<import("./domain/studio-enable-app.js").StudioAppEnable> }>;
  /** Add an app to the running Studio (domain/studio-install-app.ts): its own SDK installer, then the runtime's report. */
  installStudioApp?: (source: string, opts?: { provider?: string; replace?: boolean }) => Promise<import("./domain/studio-install-app.js").StudioAppInstall>;
  /** An installed app's own skills (the app skills contract), read from this Studio's workspace now; null when the app isn't here. */
  appSkills?: (appId: string) => import("./domain/studio-app-skills.js").AppSkills | null;
  /** This machine's own extra names for the /api browser boundary (createDaemon wires the
   *  Tailscale MagicDNS self-name lookup). Absent: loopback, IP literals and OS names only. */
  selfNameDiscovery?: () => Promise<string[]>;
  /** Test hook: one call per /api browser-boundary decision. */
  browserBoundaryObserver?: BrowserBoundaryOptions["onDecision"];
  specReviewService?: SpecReviewService;
  specLibraryService?: SpecLibraryService;
  /**
   * Phase 3a slice 3.3 — plugin discovery service (filesystem-scan over
   * vendored + claude-cache + codex-cache; reads agent.yaml for used-by).
   * Read-only; no SQL. SC-29 #8 verbatim declaration in routes/plugins.ts.
   */
  pluginDiscoveryService?: PluginDiscoveryService;
  /**
   * Slice 28 Checkpoint C-3 — skill-library discovery service.
   * Consolidates workspace + openrig-managed skill sources; resolves
   * shared-skills via daemon install path (independent of operator's
   * OPENRIG_FILES_ALLOWLIST). Read-only; no SQL. SC-29 #11.
   */
  skillLibraryDiscoveryService?: SkillLibraryDiscoveryService;
  /** Workflows in Spec Library v0 — active workflow lens persistence. */
  activeLensStore?: import("./domain/active-lens-store.js").ActiveLensStore;
  /** Rig Context / Composable Context Injection v0 (PL-014) — context_packs library service. */
  contextPackLibrary?: import("./domain/context-packs/context-pack-library-service.js").ContextPackLibraryService;
  /** Fork Primitive + Starter Agent Images v0 (PL-016) — agent_images library service. */
  agentImageLibrary?: import("./domain/agent-images/agent-image-library-service.js").AgentImageLibraryService;
  /** Fork Primitive + Starter Agent Images v0 (PL-016) — snapshot capturer. */
  snapshotCapturer?: import("./domain/agent-images/snapshot-capturer.js").SnapshotCapturer;
  /** PL-016 evidence-guard spec-roots (lazy supplier — recomputed
   *  per scan so newly-installed specs get picked up). */
  agentImageSpecRoots?: () => readonly string[];
  whoamiService?: WhoamiService;
  /** W3 single-seat, read-only runtime-policy observer. */
  permissionDriftObserver?: PermissionDriftReader;
  currentModelReader?: import("./domain/model-divergence/current-model-reader.js").CurrentModelReader;
  contextUsageStore?: import("./domain/context-usage-store.js").ContextUsageStore;
  /** 0.5.10 S04 — one on-demand, read-only health projection shared by consumers. */
  healthProjection?: import("./domain/health-detectors.js").HealthProjectionService;
  healthDiagnosis?: HealthDiagnosisService;
  healthPolicy?: HealthPolicyStore;
  healthCheckpoints?: HealthCheckpointSource;
  contextMonitor?: { pollOnce(): Promise<void> };
  /**
   * OPR.0.4.3.14 — Claude compaction enforcer, exposed to routes for the manual
   * compaction trigger (POST /api/compaction/trigger). Constructed once in
   * startup.ts and shared with ContextMonitor (same instance, so manual +
   * auto share one back-half state machine — no second restore path).
   */
  compactionEnforcer?: ClaudeCompactionEnforcer;
  piCompactionService?: import("./domain/pi-compaction-service.js").PiCompactionService;
  /**
   * GHOST-STAGE (e/Class-B) — the canonical OccupantInvalidator, constructed once in startup and
   * injected so SeatHandoverService.commit()'s re-key call actually FIRES (dev-driver's fold added
   * the optional call but no concrete impl was wired — the invalidation was dead until this).
   */
  occupantInvalidator?: import("./domain/occupant-invalidator.js").OccupantInvalidator;
  nodeCmuxService?: import("./domain/node-cmux-service.js").NodeCmuxService;
  agentActivityStore?: AgentActivityStore;
  seatAttentionReconciler?: import("./domain/seat-attention-reconciler.js").SeatAttentionReconciler;
  activityHookToken?: string;
  /** Slice 13: opted-in Claude seats' hook bridge (the waiters' routes and the seat preference). */
  hookBridge?: import("./domain/hook-bridge.js").HookBridge;
  serviceOrchestrator?: import("./domain/service-orchestrator.js").ServiceOrchestrator;
  composeAdapter?: import("./adapters/compose-services-adapter.js").ComposeServicesAdapter;
  uiDistDir?: string | null;
  /** V0.3.1 slice 05 kernel-rig-as-default — forward-fix #3 architectural.
   *  Tracker exposed via GET /api/kernel/status. Optional because tests
   *  + custom daemon compositions may construct AppDeps without auto-
   *  booting the kernel; the route returns 503 with a clear message
   *  when the tracker isn't wired. */
  kernelBootTracker?: import("./domain/kernel-boot-tracker.js").KernelBootTracker;
  /** The daemon's kernel boot again, on the same tracker, for a boot that stopped at auth_blocked
   *  (POST /api/kernel/boot, and after the TUI's kernel setup). Wired beside the tracker. */
  retryKernelBoot?: import("./domain/kernel-boot.js").KernelBootRetry;
  /** Slice 09 (OPR.0.3.2.9) — operator-context-mode bindings store.
   *  Optional: when absent, the rig-policy routes return 503. */
  rigModeStore?: import("./domain/rig-mode/rig-mode-store.js").RigModeStore;
  operatingPosture?: import("./domain/rig-mode/operating-posture.js").OperatingPostureService;
  /**
   * OPR.0.4.3.21 — daemon event-loop health monitor. Optional: when absent
   * (e.g. direct-construction test harnesses) `/healthz` keeps its exact
   * `{ status: "ok" }` body. Constructed once per daemon in startup.ts and
   * surfaced on the enriched `/healthz` payload as the wedge-detection
   * evidence (loop lag / last-tick age / utilization / healthy verdict).
   */
  eventLoopMonitor?: import("./domain/event-loop-monitor.js").EventLoopMonitor;
  /** The host's CPU sampler and the home and database paths `GET /api/ps/resources` measures. Constructed in startup.ts;
   *  absent in direct-construction test harnesses, where the route leaves its host figures out. */
  hostResources?: import("./domain/host-resources.js").HostResources;
  /** Bound HTTP is not startup-ready until native lifecycle control is published. */
  startupReady?: () => boolean;
  /** The host hold (domain/host-hold.ts), when OPENRIG_HOST_HOLD_FILE is set: health says whether it holds now, so whatever
   *  manages the machine learns it from this daemon rather than from its environment. Absent when the setting isn't. */
  hostHoldState?: () => "held" | "clear";
  /**
   * OPR.0.4.3.21 — request-duration recorder for the expensive topology
   * routes. Optional (same rationale). When present, one timing middleware is
   * registered and the rolling last/max per route is surfaced on `/healthz`.
   */
  routeTimingRecorder?: import("./domain/route-timing-recorder.js").RouteTimingRecorder;
  /**
   * OPR.0.4.3.04 — OpenRig identity/activity env stamped onto a successor
   * tmux session created by the seat-handover full-cycle composer, mirroring
   * the env NodeLauncher uses at launch. Optional; the three core identity
   * vars are always derived internally by the composer.
   */
  sessionEnv?: Record<string, string | undefined>;
  /** Per-runtime launch env merged over sessionEnv (OMP's provider keys). */
  runtimeSessionEnv?: Record<string, Record<string, string | undefined>>;
}

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function resolveDefaultUiDistDir(): string {
  return nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "..", "..", "ui", "dist");
}

export const WEB_UI_OFF_MESSAGE =
  "The OpenRig web UI is off. To turn it on, run `rig config set ui.enabled true`, then stop and start the daemon (`rig daemon stop`, `rig daemon start`).\n";

/** The answer to another computer asking for the classic UI, which is served only on loopback at this address. */
export function classicUiLocalOnlyMessage(port: string | number): string {
  return `The classic UI is available only on this computer: open http://127.0.0.1:${port}/classic/ there.\n`;
}

/** The answer to another computer asking for any other page: no web UI is served to it here. */
export const WEB_UI_NOT_SERVED_HERE_MESSAGE =
  "OpenRig's web UI isn't served on this address. Open Studio from this computer, or through your Tailscale Serve address.\n";

function safeResolveUiPath(uiDistDir: string, requestPath: string): string | null {
  const relativePath = requestPath.replace(/^\/+/, "") || "index.html";
  const resolvedPath = nodePath.resolve(uiDistDir, relativePath);
  const normalizedRoot = uiDistDir.endsWith(nodePath.sep) ? uiDistDir : `${uiDistDir}${nodePath.sep}`;
  if (resolvedPath !== uiDistDir && !resolvedPath.startsWith(normalizedRoot)) {
    return null;
  }
  return resolvedPath;
}

function fileResponse(filePath: string): Response {
  const ext = nodePath.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const body = fs.readFileSync(filePath);
  return new Response(body, {
    headers: {
      "content-type": contentType,
    },
  });
}

function isUiAssetRequestPath(requestPath: string): boolean {
  const relativePath = requestPath.replace(/^\/+/, "");
  return relativePath.startsWith("assets/")
    || relativePath === "favicon.ico"
    || relativePath === "robots.txt"
    || relativePath === "manifest.webmanifest";
}

/** Dedicated activity ingress. Never mount the host API or activity read routes here. */
export function createGuestActivityApp(deps: AppDeps): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore" as never, deps.agentActivityStore);
    c.set("sessionRegistry" as never, deps.sessionRegistry);
    c.set("eventBus" as never, deps.eventBus);
    c.set("seatActivityService" as never, deps.seatActivityService);
    c.set("runtimeAdapters" as never, deps.runtimeAdapters ?? {});
    c.set("tmuxAdapter" as never, deps.tmuxAdapter);
    // Read only by the runner permission routes, the one other thing a grant can do on this router.
    c.set("queueRepo" as never, deps.queueRepo);
    c.set("rigRepo" as never, deps.rigRepo);
    c.set("streamStore" as never, deps.streamStore);
    // Studio's address while it's ready: a seat's permission ask then points to the prompt's card in Needs you.
    c.set("studioUrl" as never, () => deps.studioEntry?.state === "ready" ? deps.studioEntry.url : undefined);
    await next();
  });
  app.route("/api/activity", guestActivityRoutes);
  return app;
}

export function createApp(deps: AppDeps): Hono {
  // Hard runtime invariant: all domain services must share the same db handle.
  if (deps.rigRepo.db !== deps.eventBus.db) {
    throw new Error("createApp: rigRepo and eventBus must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.sessionRegistry.db) {
    throw new Error("createApp: rigRepo and sessionRegistry must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.snapshotRepo.db) {
    throw new Error("createApp: snapshotRepo must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.snapshotCapture.db) {
    throw new Error("createApp: snapshotCapture must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.restoreOrchestrator.db) {
    throw new Error("createApp: restoreOrchestrator must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.rigSpecExporter.db) {
    throw new Error("createApp: rigSpecExporter must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.rigSpecPreflight.db) {
    throw new Error("createApp: rigSpecPreflight must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.rigInstantiator.db) {
    throw new Error("createApp: rigInstantiator must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.packageRepo.db) {
    throw new Error("createApp: packageRepo must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.installRepo.db) {
    throw new Error("createApp: installRepo must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.bootstrapRepo.db) {
    throw new Error("createApp: bootstrapRepo must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.discoveryRepo.db) {
    throw new Error("createApp: discoveryRepo must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.claimService.db) {
    throw new Error("createApp: claimService must share the same db handle");
  }
  if (deps.selfAttachService && deps.rigRepo.db !== deps.selfAttachService.db) {
    throw new Error("createApp: selfAttachService must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.psProjectionService.db) {
    throw new Error("createApp: psProjectionService must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.teardownOrchestrator.db) {
    throw new Error("createApp: teardownOrchestrator must share the same db handle");
  }
  if (deps.rigRepo.db !== deps.podInstantiator.db) {
    throw new Error("createApp: podInstantiator must share the same db handle");
  }

  const environmentPlatform = new EnvironmentPlatform(deps.rigRepo.db, deps.environmentDriver ?? new OpenShellDriver());
  const environmentLifecycle = new EnvironmentLifecycle(environmentPlatform, deps.queueRepo,
    deps.environmentStateRoot ?? nodePath.join(process.cwd(), ".openrig-environment-state"), async binding => {
      const current = deps.sessionRegistry.getBindingForNode(binding.nodeId!);
      if (!current?.tmuxSession || current.tmuxSession !== binding.seat) return { confirmed: false };
      const result = await deps.tmuxAdapter.killSession(current.tmuxSession, () => {
        const now = deps.sessionRegistry.getBindingForNode(binding.nodeId!);
        if (now?.id !== current.id || now.tmuxSession !== current.tmuxSession) throw new Error("The selected viewer changed");
      });
      return { confirmed: result.ok || result.code === "session_not_found" };
    });
  let completionPending = false, completionDirty = false;
  const requestCompletionCheck = () => {
    completionDirty = true;
    if (completionPending) return;
    completionPending = true;
    void (async () => {
      while (completionDirty) { completionDirty = false; await environmentLifecycle.checkCompletions(); }
    })().catch(() => {}).finally(() => { completionPending = false; });
  };
  deps.eventBus.subscribe(event => { if (event.type === "queue.updated") requestCompletionCheck(); });
  // Reconcile durable selected completions after a daemon restart; construction itself invokes no provider.
  queueMicrotask(requestCompletionCheck);
  const app = new Hono();
  if (deps.requestPhaseObserver) app.use("*", deps.requestPhaseObserver.middleware());
  // A malformed request body is a 400, not the default 500.
  app.use("*", trackJsonBodyParseErrors);
  app.onError(jsonBodyErrorHandler);
  const permissionDriftObserver = deps.permissionDriftObserver
    ?? new PermissionDriftObserver({ db: deps.rigRepo.db });

  // Inject dependencies into context for all routes
  app.use("*", async (c, next) => {
    c.set("rigRepo" as never, deps.rigRepo);
    c.set("environmentPlatform" as never, environmentPlatform);
    c.set("environmentLifecycle" as never, environmentLifecycle);
    c.set("environmentArtifactRoot" as never, deps.environmentArtifactRoot ?? nodePath.join(process.cwd(), "artifacts", "environments"));
    c.set("sessionRegistry" as never, deps.sessionRegistry);
    c.set("eventBus" as never, deps.eventBus);
    c.set("nodeLauncher" as never, deps.nodeLauncher);
    c.set("startupOrchestrator" as never, deps.startupOrchestrator);
    c.set("armSeatContinuity" as never, deps.armSeatContinuity);
    c.set("tmuxAdapter" as never, deps.tmuxAdapter);
    c.set("listProcesses" as never, deps.listProcesses);
    c.set("tmuxOptionDefaults" as never, deps.tmuxOptionDefaults);
    c.set("sessionEnv" as never, deps.sessionEnv);
    c.set("runtimeSessionEnv" as never, deps.runtimeSessionEnv);
    c.set("cmuxAdapter" as never, deps.cmuxAdapter);
    // S10 — the in-daemon gateway subsystem handle (health surface + dispatch seam).
    c.set("gatewaySubsystem" as never, deps.gatewaySubsystem);
    c.set("relayInboundHandler" as never, deps.relayInboundHandler);
    // Slice 24 — per-rig CMUX workspace launcher wiring.
    c.set(
      "cmuxLayoutService" as never,
      new CmuxLayoutService(deps.cmuxAdapter),
    );
    c.set(
      "nodeInventoryFn" as never,
      (rigId: string) => getNodeInventory(deps.rigRepo.db, rigId),
    );
    c.set("snapshotCapture" as never, deps.snapshotCapture);
    c.set("snapshotRepo" as never, deps.snapshotRepo);
    c.set("providerService" as never, deps.providerService);
    c.set("restoreOrchestrator" as never, deps.restoreOrchestrator);
    c.set("resumeMetadataRefresher" as never, deps.resumeMetadataRefresher);
    c.set("rigSpecExporter" as never, deps.rigSpecExporter);
    c.set("rigSpecPreflight" as never, deps.rigSpecPreflight);
    c.set("rigInstantiator" as never, deps.rigInstantiator);
    c.set("packageRepo" as never, deps.packageRepo);
    c.set("installRepo" as never, deps.installRepo);
    c.set("installEngine" as never, deps.installEngine);
    c.set("installVerifier" as never, deps.installVerifier);
    c.set("bootstrapOrchestrator" as never, deps.bootstrapOrchestrator);
    c.set("bootstrapRepo" as never, deps.bootstrapRepo);
    c.set("discoveryCoordinator" as never, deps.discoveryCoordinator);
    c.set("discoveryRepo" as never, deps.discoveryRepo);
    c.set("claimService" as never, deps.claimService);
    c.set("selfAttachService" as never, deps.selfAttachService);
    c.set("rigExpansionService" as never, deps.rigExpansionService);
    c.set("rigLifecycleService" as never, deps.rigLifecycleService);
    c.set("psProjectionService" as never, deps.psProjectionService);
    c.set("hostResources" as never, deps.hostResources);
    c.set("upRouter" as never, deps.upRouter);
    c.set("teardownOrchestrator" as never, deps.teardownOrchestrator);
    c.set("podInstantiator" as never, deps.podInstantiator);
    c.set("podBundleSourceResolver" as never, deps.podBundleSourceResolver);
    c.set("runtimeAdapters" as never, deps.runtimeAdapters ?? {});
    c.set("transcriptStore" as never, deps.transcriptStore);
    c.set("runnerChannel" as never, deps.runnerChannel);
    c.set("codexHookList" as never, deps.codexHookList);
    c.set("codexRunningHomes" as never, deps.codexRunningHomes);
    c.set("sessionTransport" as never, deps.sessionTransport);
    c.set("askService" as never, deps.askService);
    c.set("wakeResolveService" as never, deps.wakeResolveService);
    c.set("chatRepo" as never, deps.chatRepo);
    c.set("streamStore" as never, deps.streamStore);
    // Studio's address while it's ready: a seat's permission ask then points to the prompt's card in Needs you.
    c.set("studioUrl" as never, () => deps.studioEntry?.state === "ready" ? deps.studioEntry.url : undefined);
    c.set("queueRepo" as never, deps.queueRepo);
    c.set("inboxHandler" as never, deps.inboxHandler);
    c.set("outboxHandler" as never, deps.outboxHandler);
    // The seat reaper (when one runs here): rig seat status reads why an awake on_demand seat isn't sleeping now.
    c.set("seatReaper" as never, deps.seatReaper);
    c.set("standbySends" as never, deps.standbySends);
    c.set("shadowCapture" as never, deps.shadowCapture);
    c.set("shadowCaptureError" as never, deps.shadowCaptureError);
    c.set("projectClassifier" as never, deps.projectClassifier);
    c.set("classifierLeaseManager" as never, deps.classifierLeaseManager);
    c.set("codexConfigChanges" as never, deps.codexConfigChanges);
    c.set("classificationAttemptLedger" as never, deps.classificationAttemptLedger);
    c.set("viewProjector" as never, deps.viewProjector);
    c.set("watchdogJobsRepo" as never, deps.watchdogJobsRepo);
    c.set("watchdogHistoryLog" as never, deps.watchdogHistoryLog);
    c.set("watchdogPolicyEngine" as never, deps.watchdogPolicyEngine);
    c.set("watchdogScheduler" as never, deps.watchdogScheduler);
    c.set("networkConnector" as never, deps.networkConnector);
    c.set("fleetInventory" as never, deps.fleetInventory);
    c.set("workflowRuntime" as never, deps.workflowRuntime);
    c.set("workflowBuiltinSpecsDir" as never, deps.workflowBuiltinSpecsDir);
    c.set("workflowsFolderDir" as never, deps.workflowsFolderDir);
    c.set("workflowSpecCache" as never, deps.workflowSpecCache);
    c.set("missionControlReadLayer" as never, deps.missionControlReadLayer);
    c.set("missionControlWriteContract" as never, deps.missionControlWriteContract);
    c.set("missionControlActionLog" as never, deps.missionControlActionLog);
    c.set("missionControlFleetCliCapability" as never, deps.missionControlFleetCliCapability);
    c.set("sliceIndexer" as never, deps.sliceIndexer);
    c.set("proofSourceWatch" as never, deps.proofSourceWatch);
    c.set("sliceDetailProjector" as never, deps.sliceDetailProjector);
    c.set("reviewGatherer" as never, deps.reviewGatherer);
    c.set("terminalService" as never, deps.terminalService);
    c.set("filesAllowlist" as never, deps.filesAllowlist);
    c.set("settingsStore" as never, deps.settingsStore);
    c.set("previewRateLimiter" as never, deps.previewRateLimiter);
    c.set("fileWriteService" as never, deps.fileWriteService);
    c.set("studioFiles" as never, deps.studioFiles);
    c.set("progressIndexer" as never, deps.progressIndexer);
    c.set("steeringComposer" as never, deps.steeringComposer);
    c.set("missionControlAuditBrowse" as never, deps.missionControlAuditBrowse);
    c.set("missionControlNotificationDispatcher" as never, deps.missionControlNotificationDispatcher);
    c.set("specReviewService" as never, deps.specReviewService);
    c.set("specLibraryService" as never, deps.specLibraryService);
    c.set("pluginDiscoveryService" as never, deps.pluginDiscoveryService);
    c.set("skillLibraryDiscoveryService" as never, deps.skillLibraryDiscoveryService);
    c.set("activeLensStore" as never, deps.activeLensStore);
    c.set("contextPackLibrary" as never, deps.contextPackLibrary);
    c.set("agentImageLibrary" as never, deps.agentImageLibrary);
    c.set("snapshotCapturer" as never, deps.snapshotCapturer);
    c.set("whoamiService" as never, deps.whoamiService);
    c.set("permissionDriftObserver" as never, permissionDriftObserver);
    c.set("contextUsageStore" as never, deps.contextUsageStore);
    c.set("currentModelReader" as never, deps.currentModelReader);
    c.set("healthProjection" as never, deps.healthProjection);
    c.set("healthDiagnosis" as never, deps.healthDiagnosis);
    c.set("healthPolicy" as never, deps.healthPolicy);
    c.set("healthCheckpoints" as never, deps.healthCheckpoints);
    c.set("contextMonitor" as never, deps.contextMonitor);
    c.set("compactionEnforcer" as never, deps.compactionEnforcer);
    c.set("piCompactionService" as never, deps.piCompactionService);
    c.set("occupantInvalidator" as never, deps.occupantInvalidator);
    c.set("nodeCmuxService" as never, deps.nodeCmuxService);
    c.set("agentActivityStore" as never, deps.agentActivityStore);
    c.set("seatAttentionReconciler" as never, deps.seatAttentionReconciler);
    // Slice 15 — wire seatActivityService into request context so the
    // /api/rigs/:id/nodes route can enrich entries with terminalActive +
    // hasAssignedWork via attachTerminalActivityAndWork.
    c.set("seatActivityService" as never, deps.seatActivityService);
    c.set("seatStructuralActivityService" as never, deps.seatStructuralActivityService);
    c.set("seatIdentityReconciler" as never, deps.seatIdentityReconciler);
    c.set("activityHookToken" as never, deps.activityHookToken);
    c.set("hookBridge" as never, deps.hookBridge);
    c.set("serviceOrchestrator" as never, deps.serviceOrchestrator);
    c.set("composeAdapter" as never, deps.composeAdapter);
    c.set("kernelBootTracker" as never, deps.kernelBootTracker);
    c.set("retryKernelBoot" as never, deps.retryKernelBoot);
    c.set("rigModeStore" as never, deps.rigModeStore);
    c.set("operatingPosture" as never, deps.operatingPosture);
    c.set("db" as never, deps.rigRepo.db);
    c.set("terminalBearerToken" as never, deps.terminalBearerToken ?? null);
    await next();
  });

  // OPR.0.4.3.21 — ONE request-duration middleware for the expensive topology
  // routes (rigs summary/graph, nodes, ps). Registered only when a recorder is
  // wired (production); the internal expensiveRouteLabel gate makes it a no-op
  // for every other path, so cheap routes pay nothing.
  if (deps.routeTimingRecorder) {
    app.use("*", createRouteTimingMiddleware(deps.routeTimingRecorder));
  }

  // The request-timing observer, wired via the exported seam (createSlowOpRequestMiddleware) so the
  // middleware contract is unit-tested hermetically and this line is the pinned enable path. Registered
  // only when a recorder is wired (production); measurement-only + isolated (a throw never becomes a 500).
  if (deps.slowOpRecorder?.recordRequest) {
    app.use("*", createSlowOpRequestMiddleware(deps.slowOpRecorder));
  }
  // Mutation trace: same registration seam and isolation contract as the request-timing
  // observer above — registered only when the trace is turned on (opt-in), and it rides
  // the recorder's bounded diagnostics path rather than writing on the request thread.
  if (deps.mutationTrace) {
    app.use("*", createMutationTraceMiddleware(deps.mutationTrace));
  }

  // The reverse channel: a machine with no route in dials this home and holds one WebSocket; its `transport: reverse` entry is
  // served over that channel through the same fetch, registry and socket seams every remote path reads (domain/hosts/reverse-channel.ts).
  // On when OPENRIG_REVERSE_CHANNEL=1 (a home that machines dial sets it); off, nothing below changes and no route exists.
  const reverseHub = process.env.OPENRIG_REVERSE_CHANNEL === "1" ? new ReverseChannelHub({ pingMs: 15_000 }) : null;
  if (reverseHub) app.use("*", reverseChannelContext(reverseHub));
  // The stuck sweep reads other hosts outside any request: the same registry and fetch the requests get above.
  deps.remoteHostReads = reverseHub
    ? { loadRegistry: reverseHub.registryVia(loadHostRegistry), fetchImpl: reverseHub.fetchVia(undefined) }
    : { loadRegistry: loadHostRegistry };
  // The machine's side: any daemon can dial its home once linked (`rig host dial-home`); it only dials when dial-home.json says where.
  // Behind a sign-in door (OPENRIG_REVERSE_ENTRANCE), frames from the home go to the door's daemon listener, never this daemon's own.
  const entrance = reverseEntrance(process.env.OPENRIG_REVERSE_ENTRANCE);
  const ownListener = (): string | null => {
    const l = deps.boundListeners?.()[0];
    if (!l) return null;
    const host = l.address === "0.0.0.0" || l.address === "::" ? "127.0.0.1" : l.address.includes(":") ? `[${l.address}]` : l.address;
    return `http://${host}:${l.port}`;
  };
  // The link's token: the environment's operator token, else a private file the first link makes, read live by pairing and the
  // dialer. The routes' bearer checks below keep the environment's token only, so making the file changes nobody's access.
  const linkToken = createLinkToken(deps.missionControlBearerToken ?? null);
  const homeDialer = deps.homeDialer ?? new HomeDialer({
    token: () => linkToken.current(),
    localProblem: () => (entrance.kind === "invalid" ? entrance.why : null),
    localUrl: () => (entrance.kind === "door" ? entrance.url : entrance.kind === "invalid" ? null : ownListener()),
    // A link attempt's pairing requests go to this daemon itself: before pairing the home holds no pass for this machine's door.
    ownUrl: ownListener,
    log: (line) => console.log(line),
  });
  deps.homeDialer = homeDialer;

  // Browser boundary: target name and browser Origin, checked once per /api request
  // (WebSocket upgrades included), before the remote read-through and every route.
  app.use("/api/*", browserBoundary({
    webUiEnabled: deps.webUiEnabled === true,
    bearerTokens: [deps.terminalBearerToken, deps.missionControlBearerToken],
    allowedOrigins: bootAllowList("OPENRIG_ALLOWED_ORIGINS", "daemon.allowed_origins", deps.settingsStore),
    allowedHosts: bootAllowList("OPENRIG_ALLOWED_HOSTS", "daemon.allowed_hosts", deps.settingsStore),
    discoverSelfNames: deps.selfNameDiscovery,
    onDecision: deps.browserBoundaryObserver,
  }));

  // OPR.0.4.6.MH2 FR-2/FR-7 — the single-host READ-THROUGH edge (the read
  // twin of the mission-control remote-forward). Consumes a `?host=<id>`
  // envelope on allowlisted GET reads; refuses non-GET / non-allowlisted
  // requests carrying a remote envelope with a structured MH-3-boundary
  // error, never forwarding them. Absent/local host param falls through to
  // the existing handlers untouched (the FR-2 zero-regression negative).
  app.use("/api/*", hostReadThrough());

  app.get("/healthz", (c) => {
    if (deps.startupReady?.() === false) return c.json({ status: "starting", pid: process.pid }, 503);
    // OPR.0.4.3.21 — enrich the health surface with event-loop wedge evidence
    // when the monitor is wired. Process identity is additive with or without the monitor.
    // OPR.0.4.4.11 FR-7 — a STAMPED build additionally carries
    // {semver, commit, dirty, builtAt}; dev runs add NOTHING (stampFields is
    // {} without a stamp — no invented identity, legacy bodies preserved).
    const stamp = stampFields();
    // Self-report for the optional CLI effective-user check, not authentication.
    const euid = process.geteuid?.();
    const databaseContext = deps.databaseWarnings?.length ? { databaseWarnings: deps.databaseWarnings } : {};
    const processIdentity = { ...databaseContext, pid: process.pid, ...(euid === undefined ? {} : { euid }) };
    // 51-09 increment 3 (arch ruling 2e1b737f; local always-suffix rendering since
    // superseded by the 2026-08-27 root invariant) — expose the daemon's boot-reconciled
    // self-host id so the CLI edge can detect cross-host targets, self-resolve a
    // self-suffixed reply hint, and construct the origin triple at the FORWARDING
    // boundary (ONE identity source). ADDITIVE
    // on the FR-7 stamp precedent: ABSENT before the boot reconcile (getSelfHostId
    // is null → {} → no invented identity, legacy bodies byte-preserved). NEVER
    // ownName/host.name (display-only, DP4 — the conflation this slice kills).
    const self = getSelfHostId();
    // Slice 14 §2c — legibility BEFORE the cross-machine failure. A host running a generated id is
    // in a materially different state from one running its registered name (remote callers cannot
    // resolve it), and until now nothing said which state you were in until a message failed.
    const selfHost = self
      ? {
          selfHostId: self,
          selfHostIdSource: getSelfHostIdSource(),
        }
      : {};
    const monitor = deps.eventLoopMonitor;
    const slowOperations = deps.slowOpRecorder?.snapshot
      ? { slowOperations: deps.slowOpRecorder.snapshot() }
      : {};
    // S20 — bind provenance on the health surface (ADDITIVE; absent = legacy body):
    // adoption gates derive the REQUIRED listener set from the plan. Bound sockets
    // are separate evidence, and do not imply reachability from another machine.
    const bind = {
      ...(deps.bindPlan ? { bind: deps.bindPlan } : {}),
      ...(deps.boundListeners ? { listeners: deps.boundListeners() } : {}),
    };
    // S02 — quiet is cheap but observable: the standing stuck sweep's heartbeat rides
    // healthz (ADDITIVE; absent = legacy body), so a clean sweep needs no row and a
    // failing sweep is loud without one.
    const stuckSweep = deps.stuckSweepStatus ? { stuckSweep: deps.stuckSweepStatus.snapshot() } : {};
    // S01 — the wake ladder's heartbeat is half of the operator rung's honest delivery
    // floor (escalation view + daemon-health); same additive contract.
    const wakeLadder = deps.wakeLadderStatus ? { wakeLadder: deps.wakeLadderStatus.snapshot() } : {};
    // #3315 — the daemon answering (status "ok") is not its terminals answering: `terminals` says whether its tmux
    // server is reachable, from memory, without calling tmux. ADDITIVE; absent = legacy body.
    const terminals = deps.terminalReachability ? { terminals: deps.terminalReachability.snapshot() } : {};
    // Health is unauthenticated: report only a conservative executable name, never arguments or paths.
    const backgroundWork = (() => {
      if (!deps.seatIdentityReconciler) return {};
      try {
        return { backgroundWork: deps.seatIdentityReconciler.backgroundWorkUnknown()
          .map(({ processes, ...item }) => ({ ...item, processes: processes.map(({ pid, startedAt, command }) => {
            const executable = nodePath.basename(command.trim().split(/\s+/, 1)[0] ?? "");
            return { pid, startedAt, command: /^[a-zA-Z0-9._+-]{1,128}$/.test(executable) ? executable : "unknown" };
          }) })) };
      } catch {
        return { backgroundWorkUnavailable: true };
      }
    })();
    const serveConfig = deps.studioServeConfig?.();
    const served = deps.studioEntry?.state === "ready" ? deps.studioServed?.() : undefined;
    // The host hold, only where it's configured (ADDITIVE; absent = not configured, or a daemon without it).
    const hostHold = deps.hostHoldState ? { hostHold: deps.hostHoldState() } : {};
    const studio = deps.studioEntry ? { studio: { ...deps.studioEntry, ...(serveConfig ? { serveConfig } : {}),
      ...(served ? { served: { origins: served.origins, publicOrigins: served.publicOrigins } } : {}) } } : {};
    if (!monitor) {
      return c.json({ status: "ok", ...processIdentity, ...stamp, ...selfHost, ...slowOperations, ...bind, ...stuckSweep, ...wakeLadder, ...terminals, ...backgroundWork, ...studio, ...hostHold });
    }
    const eventLoop = monitor.snapshot();
    return c.json({
      status: "ok",
      ...processIdentity,
      ...stamp,
      ...selfHost,
      eventLoop,
      routeTimings: deps.routeTimingRecorder?.snapshot() ?? {},
      ...slowOperations,
      ...bind,
      ...stuckSweep,
      ...wakeLadder,
      ...backgroundWork,
      ...terminals,
      ...studio,
      ...hostHold,
    });
  });

  app.route("/api/rigs", rigsRoutes);
  // An agent drives, focuses and annotates this machine's apps (rig studio drive|focus|annotate), as the seat its transport header names,
  // gated as a seat's queue writes are: an agent's seat never holds the operator bearer (the daemon strips it from the seats' environment),
  // so this takes none. It's carried to Studio's agent-write path with the key Studio was given at start; Studio checks the seat is live
  // and the app is registered, sets `by` to the seat, and hands the contract's own body to the app's runtime.
  // An agent's request is read only up to what Studio's agent-write takes (256 KiB), so a larger one is refused here, before the shared
  // daemon holds it; Studio refuses it too, so nothing that works is refused.
  const STUDIO_AGENT_BODY_MAX = 256 * 1024;   // Studio's agent-write readBody cap
  app.on(["GET", "POST"], "/api/studio/apps/:app/:verb", bodyLimit({ maxSize: STUDIO_AGENT_BODY_MAX,
    onError: (c) => c.json({ ok: false, why: "That's too large for an app's request (over 256 KB). Nothing was sent." }, 413) }), async c => {
      // A browser page never acts as an agent, even one at this daemon's own address: browsers send an Origin or Sec-Fetch-Site
      // (a same-origin GET too); the CLI's request carries neither.
      if (c.req.header("origin") !== undefined || c.req.header("sec-fetch-site") !== undefined) {
        return c.json({ ok: false, why: "Run rig studio from an agent's seat: a browser page can't act as an agent." }, 403);
      }
      const { app: appId, verb } = c.req.param();
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(appId) || !["drive", "focus", "annotations", "open"].includes(verb)) {
        return c.json({ ok: false, why: "Use an app's id and drive, focus, annotations or open." }, 400);
      }
      if (verb === "open" && c.req.method !== "POST") return c.json({ ok: false, why: "Open an app with rig studio open <app>." }, 400);
      // A link to an app is for an agent on this machine: never minted for a client at another address, or one a proxy relayed.
      if (verb === "open" && !fromLocalClient(c)) return c.json({ ok: false, why: "Open this machine's apps from an agent's seat on this machine." }, 403);
      const seat = c.req.header(SENDER_IDENTITY_HEADER)?.trim();
      if (!seat) return c.json({ ok: false, error: "actor_required", why: "Run this from an agent's seat, so Studio knows which agent it is." }, 400);
      const entry = deps.studioEntry;
      const studio = entry?.state === "ready" ? (entry.upstream ?? entry.url) : undefined;
      if (!studio || !deps.studioDaemonKey) return c.json({ ok: false, why: "This machine's Studio isn't running." }, 503);
      const query = new URL(c.req.url).search;
      // The body first (bounded above; the limit's own refusal passes through to it), so the custody check sits next to the forward.
      let body: string | undefined;
      if (c.req.method === "POST") {
        try { body = await c.req.text(); }
        catch (error) {
          if ((error as Error)?.name === "BodyLimitError") throw error;
          return c.json({ ok: false, why: "The request didn't arrive whole. Nothing was sent." }, 400);
        }
      }
      // A runtime switch's retired predecessor, or its staged successor before commit, doesn't act as the seat here either (as queue writes).
      const custody = runtimeSwitchCustodyRefusal(deps.rigRepo.db, canonicalSenderSession(seat), c.req.header(OCCUPANT_GENERATION_HEADER));
      if (custody) return c.json({ ...custody.body, why: custody.body.message }, custody.status);   // rig studio prints `why`
      try {
        const res = await fetch(`${studio.replace(/\/+$/, "")}/api/studio/agent-write/${appId}/${verb}${query}`, {
          method: c.req.method,
          headers: { "content-type": "application/json", "x-openrig-daemon-key": deps.studioDaemonKey, "x-openrig-session": canonicalSenderSession(seat) },
          ...(body !== undefined ? { body } : {}),
          // Never followed: the request carries OpenRig's key and the seat, and a redirect (a door's sign-in page) would carry them elsewhere.
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status >= 300 && res.status < 400) return c.json({ ok: false, why: "This machine's Studio sent the agent's request elsewhere instead of taking it, so nothing was sent." }, 502);
        return new Response(await res.text(), { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });
      } catch {
        return c.json({ ok: false, why: "This machine's Studio didn't answer." }, 502);
      }
    });
  app.post("/api/studio/extensions/:kind/:id/disable",
    authBearerTokenMiddleware({ expectedToken: deps.missionControlBearerToken ?? null }), async c => {
      const { kind, id } = c.req.param();
      // The route accepts one extension name, never a path outside its workspace.
      if ((kind !== "app" && kind !== "provider") || !id || id === "." || id === ".." || /[\\/\0]/.test(id)) {
        return c.json({ error: "invalid_extension", message: "Use an app or provider and its extension name." }, 400);
      }
      if (!deps.disableStudioExtension) return c.json({ error: "studio_not_configured", message: "Managed Studio is not configured on this daemon." }, 503);
      try { return c.json(await deps.disableStudioExtension(kind, id)); }
      catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        return c.json({ error: "studio_extension_recovery_failed",
          message: missing ? `This Studio has no ${kind} extension named "${id}".` : error instanceof Error ? error.message : String(error) },
          missing ? 404 : 500);
      }
    });

  // Add an app: { source: an absolute app folder, provider?: an absolute provider folder, replace?: true to replace one already there }. The owner's own token, as the disable above.
  app.post("/api/studio/apps/install",
    authBearerTokenMiddleware({ expectedToken: deps.missionControlBearerToken ?? null }), async c => {
      const body = await c.req.json().catch(() => null) as { source?: unknown; provider?: unknown; replace?: unknown } | null;
      const source = typeof body?.source === "string" ? body.source : "", provider = typeof body?.provider === "string" ? body.provider : "";
      if (!source || !nodePath.isAbsolute(source) || source.includes("\0") || (provider && (!nodePath.isAbsolute(provider) || provider.includes("\0"))))
        return c.json({ error: "invalid_app_source", message: "Give the app's folder as an absolute path (and its provider's, if it has one)." }, 400);
      if (!deps.installStudioApp) return c.json({ error: "studio_not_configured", message: "Managed Studio is not configured on this daemon." }, 503);
      const opts = { ...(provider ? { provider } : {}), ...(body?.replace === true ? { replace: true } : {}) };
      try { return c.json(await deps.installStudioApp(source, Object.keys(opts).length ? opts : undefined)); }
      catch (error) {
        if ((error as Error)?.name === "StudioAppRefused") return c.json({ error: "app_refused", message: (error as Error).message }, 422);
        // Stopped partway (domain StudioAppStopped): not a refusal, since the app may be partly added.
        if ((error as Error)?.name === "StudioAppStopped") return c.json({ error: "installer_stopped", message: (error as Error).message }, 500);
        // Copied but not enabled (domain StudioAppPartial): the files are in the Studio, so not a refusal either.
        if ((error as Error)?.name === "StudioAppPartial") return c.json({ error: "app_partly_added", message: (error as Error).message }, 409);
        return c.json({ error: "studio_app_install_failed", message: error instanceof Error ? error.message : String(error) }, 500);
      }
    });

  // Each app's agent (the app skills contract): the seat that gets the app's skills. Any admitted person may pick or change it (the Studio
  // host asks with this daemon's token, as install); `by` is attribution only. POST { seat: <session> | null, by? }: the old seat loses the
  // app's skills, the new one gets them; no pick, no skill.
  const appAgentDeps = () => appAgentModule.appAgentDepsOf({ db: deps.rigRepo.db, appSkills: deps.appSkills!, sessionRegistry: deps.sessionRegistry,
    ...(deps.settingsStore ? { settingsStore: deps.settingsStore } : {}), ...(deps.sessionTransport ? { sessionTransport: deps.sessionTransport as never } : {}) });
  app.get("/api/studio/app-agents",
    authBearerTokenMiddleware({ expectedToken: deps.missionControlBearerToken ?? null }), c => {
      const { AppAgentStore } = appSkillsModule;
      const agents = new AppAgentStore(deps.rigRepo.db).list().map((a) => {
        const seat = appAgentModule.seatOf(deps.rigRepo.db, a.rigId, a.logicalId);
        return { app: a.appId, seat: seat?.sessionName ?? null, runtime: seat?.runtime ?? null, setAt: a.setAt, setBy: a.setBy };
      });
      return c.json({ agents });
    });
  app.post("/api/studio/app-agents/:app",
    authBearerTokenMiddleware({ expectedToken: deps.missionControlBearerToken ?? null }), async c => {
      const appId = c.req.param("app");
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(appId)) return c.json({ error: "invalid_app_id", message: "Give the app's id." }, 400);
      const body = await c.req.json().catch(() => null) as { seat?: unknown; by?: unknown } | null;
      if (!body || typeof body !== "object" || Array.isArray(body) || !("seat" in body) || (body.seat !== null && (typeof body.seat !== "string" || !body.seat.trim())))
        return c.json({ error: "invalid_request", message: "Give { seat: <session> } to pick an agent, or { seat: null } to have none." }, 400);
      if (!deps.appSkills) return c.json({ error: "studio_not_configured", message: "Managed Studio is not configured on this daemon." }, 503);
      const r = await appAgentModule.setAppAgent(appAgentDeps(), appId, body.seat === null ? null : String(body.seat).trim(), typeof body.by === "string" ? body.by : "");
      return r.ok ? c.json(r) : c.json({ error: r.error, message: r.message }, r.status);
    });

  // The apps this Studio's installed release ships, each on or off. The owner's own token, as install.
  app.get("/api/studio/apps/shipped",
    authBearerTokenMiddleware({ expectedToken: deps.missionControlBearerToken ?? null }), c => {
      if (!deps.shippedStudioApps) return c.json({ error: "studio_not_configured", message: "Managed Studio is not configured on this daemon." }, 503);
      const apps = deps.shippedStudioApps();
      return apps ? c.json({ apps }) : c.json({ error: "no_studio_release", message: "This Studio has no installed release, so it ships no apps to turn on." }, 409);
    });

  // Turn on an app the Studio ships: { id } waits for the Studio's restart and answers its report; { id, wait: false } answers 202 as soon
  // as it's checked (the Studio host asks this way: it restarts with the Studio, so it can't wait). The owner's own token, as install.
  app.post("/api/studio/apps/enable",
    authBearerTokenMiddleware({ expectedToken: deps.missionControlBearerToken ?? null }), async c => {
      const body = await c.req.json().catch(() => null) as { id?: unknown; wait?: unknown } | null;
      const id = typeof body?.id === "string" ? body.id : "";
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) return c.json({ error: "invalid_app_id", message: "Give the app's id, as `rig ui apps` lists it." }, 400);
      if (body && "wait" in body && typeof body.wait !== "boolean") return c.json({ error: "invalid_request", message: "wait is true or false." }, 400);
      if (!deps.enableStudioApp) return c.json({ error: "studio_not_configured", message: "Managed Studio is not configured on this daemon." }, 503);
      const named = (error: unknown) => (error as Error)?.name, message = (error: unknown) => error instanceof Error ? error.message : String(error);
      // Refusals before anything changed: a 404 for an app it doesn't ship, a 409 for one it can't turn on here; anything else is a failure.
      const failed = (error: unknown) => named(error) === "StudioAppNotShipped" ? c.json({ error: "app_not_shipped", message: message(error) }, 404)
        : named(error) === "StudioAppIncomplete" ? c.json({ error: "app_incomplete", message: message(error) }, 409)
        : named(error) === "StudioRestartUnsupported" ? c.json({ error: "restart_unsupported", message: message(error) }, 409)
        : c.json({ error: "studio_app_enable_failed", message: message(error) }, 500);
      let started;
      try { started = await deps.enableStudioApp(id); } catch (error) { return failed(error); }
      if (body?.wait === false) {
        started.done.catch((error) => console.error(`[studio] turning on ${id}:`, error instanceof Error ? error.message : error));
        // Already on: the runtime's own report (immediate: it doesn't wait), so an app that's on but failing says so.
        if (started.app.on) { try { return c.json(await started.done); } catch (error) { return failed(error); } }
        return c.json({ id, name: started.app.name, state: "restarting" }, 202);
      }
      try { return c.json(await started.done); } catch (error) { return failed(error); }
    });

  app.route("/api/rigs/:rigId/delivery-drain", rigDeliveryDrainRoutes);
  app.get("/api/operations/capabilities", (c) => c.json({ contract: OPERATION_CONTRACT, kinds: OPERATION_KINDS }));
  app.get("/api/team-operations/capabilities", (c) => c.json(teamOperationsCapabilities()));
  // What each delivery route declares it supports, and with ?session=, the route and declaration of the member that
  // address names.
  app.get("/api/member-connection/capabilities", (c) => {
    const member = c.req.query("session")?.trim();
    return c.json({ contract: MEMBER_CONNECTION_CONTRACT, routes: ROUTE_DECLARATIONS,
      ...(member ? { member: resolveMemberConnection(deps.rigRepo.db, deps.queueRepo, member) } : {}) });
  });
  app.route("/api/rigs/:rigId/sessions", sessionsRoutes);
  // Slice 24 — per-rig CMUX workspace launcher.
  app.route("/api/rigs/:rigId/cmux", rigCmuxRoutes);
  app.route("/api/rigs/:rigId/nodes", nodesRoutes);
  app.route("/api/sessions", sessionAdminRoutes);
  app.route("/api/adapters", adaptersRoutes);
  app.route("/api/events", eventsRoute);
  app.route("/api/rigs/:rigId/snapshots", snapshotsRoutes);
  app.route("/api/rigs/:rigId/restore", restoreRoutes);
  app.route("/api/crash-cart", crashCartRoutes);
  app.route("/api/rigs/import", rigspecImportRoutes);
  app.get("/api/rigs/:rigId/spec", handleExportYaml);
  app.get("/api/rigs/:rigId/spec.json", handleExportJson);
  app.route("/api/packages", packagesRoutes);
  app.route("/api/agents", agentsRoutes);
  app.route("/api/bootstrap", bootstrapRoutes);
  app.route("/api/discovery", discoveryRoutes);
  app.route("/api/bundles", bundleRoutes);
  app.route("/api/ps", psRoutes);
  app.route("/api/up", upRoutes);
  app.route("/api/info", infoRoutes());
  app.route("/api/down", downRoutes);
  app.route("/api/routing-dependencies", routingDependenciesRoutes);
  app.route("/api/kernel", kernelStatusRoutes);
  app.route("/api/startup", startupRoutes);
  app.route("/api/transcripts", transcriptRoutes());
  app.route("/api/transport", transportRoutes({ bearerToken: deps.terminalBearerToken ?? null }));
  // OPR.0.4.3.14 — manual compaction trigger (same terminal-bearer posture as
  // transport, since it drives a send into the target seat).
  app.route("/api/compaction", compactionRoutes({ bearerToken: deps.terminalBearerToken ?? null }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let injectWebSocket: (server: any) => void = () => {};
  // Terminal API clients also run outside the daemon's web UI; keep the existing auth and browser boundary.
  if (deps.enableNodeWebSocket) {
    const ws = createNodeWebSocket({ app });
    injectWebSocket = ws.injectWebSocket as never;
    _lastInjectWebSocket = injectWebSocket;
    const closeTerminalSessions = registerTerminalWs(app, ws.upgradeWebSocket as never, { bearerToken: deps.terminalBearerToken ?? null,
      fixedGeometry: () => deps.settingsStore?.resolveOne("terminal.fixed_geometry").value === true });
    if (reverseHub) {
      registerReverseChannelRoute(app, ws.upgradeWebSocket as never, reverseHub);
      // Pairing a machine that can't be reached: the owner's attempts (operator bearer) and the machine's attempt connection.
      registerAttemptRoutes(app, ws.upgradeWebSocket as never, reverseHub, new ReverseAttempts(reverseHub),
        authBearerTokenMiddleware({ expectedToken: deps.missionControlBearerToken ?? null }) as never,
        { dialUrl: () => process.env.OPENRIG_REVERSE_DIAL_URL?.trim() || null });
    }
    // Shutdown's connections phase closes these clients; the terminals' cleanup is awaited before tmux control closes.
    _lastWebSocketShutdown = { closeWebSocketConnections: () => closeWebSocketServer(ws.wss), closeTerminalSessions };
  }
  app.route("/api/activity", activityRoutes);
  app.route("/api/ask", askRoutes);
  app.route("/api/wake-resolve", wakeResolveRoutes);
  app.route("/api/specs/review", specReviewRoutes());
  app.route("/api/specs/library", specLibraryRoutes());
  app.route("/api/plugins", pluginsRoutes());
  // Slice 28 C-3 — skill-library + per-skill file endpoints (SC-29 #11).
  app.route("/api/skills", skillsRoutes());
  app.route("/api/config", configRoutes());
  app.route("/api/context-packs", contextPacksRoutes());
  app.route("/api/context", contextCheckRoutes({ operatorToken: deps.missionControlBearerToken ?? null }));
  app.route("/api/agent-images", agentImagesRoutes({
    specRoots: deps.agentImageSpecRoots ?? (() => []),
  }));
  app.route("/api/community-harnesses", communityHarnessesRoutes());
  app.route("/api/whoami", whoamiRoutes());
  // Slice-04 OPR.0.5.0.4: registered so the endpoints exist and 503 honestly; the providerService
  // is not set in context until the collection/service seam (C) wires it (until then -> 503).
  app.route("/api/provider", providerRoutes());
  app.route("/api/environments", environmentRoutes);
  app.route("/api/seat", seatRoutes);
  app.route("/api/hook-bridge", hookBridgeRoutes);
  app.route("/api/rigs/:rigId/chat", chatRoutes());
  app.route("/api/stream", streamRoutes());
  app.route("/api/queue", queueRoutes({ operatorToken: deps.missionControlBearerToken ?? null }));
  // #4903: exec run events: the connector's report, on its queue writes' terms, and the run's stream for clients on this machine.
  const execRunEvents = deps.queueRepo ? new ExecRunEvents(deps.rigRepo.db, deps.queueRepo, {}, deps.eventBus) : undefined;
  app.route("/api/exec", execRunRoutes({ events: execRunEvents }));
  app.route("/api/queue-transfer", queueTransferRoutes({ db: deps.rigRepo.db, repo: deps.queueRepo,
    bearerToken: deps.missionControlBearerToken ?? null }));
  app.route("/api/workspace", workspaceRoutes({ bearerToken: deps.missionControlBearerToken ?? null }));
  app.route("/api/projects", projectsRoutes());
  app.route("/api/views", viewsRoutes());
  app.route("/api/watchdog", watchdogRoutes());
  app.route("/api/workflow", workflowRoutes());
  const coreAppAccess = deps.queueRepo ? new CoreAppAccess(deps.queueRepo.db, deps.queueRepo) : undefined;
  app.route("/api/apps", coreAppRoutes({ access: coreAppAccess, operatorToken: deps.missionControlBearerToken, runEvents: execRunEvents,
    job: coreAppAccess && deps.queueRepo && deps.missionControlWriteContract
      ? new CoreAppJob(coreAppAccess, deps.queueRepo, deps.eventBus, deps.missionControlWriteContract, new MissionControlActionLog(deps.queueRepo.db)) : undefined }));
  app.route(
    "/api/mission-control",
    missionControlRoutes({ bearerToken: deps.missionControlBearerToken ?? null }),
  );
  // OPR.0.4.6.MH1 FR-5/FR-6 — THE narrow named host add/pair route family
  // (arch P1: add + pair handshake only). Same operator-bearer posture as
  // mission-control for the write seams; the pair-request issuance legs
  // are deliberately open (pre-token bootstrap).
  app.route(
    "/api/hosts",
    hostsRoutes({ bearerToken: deps.missionControlBearerToken ?? null, linkToken, reverseHub, homeDialer }),
  );
  // A selected local seat's connections to a remote hub (`rig network`): bindings, status and disconnect. Its writes carry
  // a participant's token, so they take the same operator-bearer posture as the hosts routes.
  // One network agent's direct messages, read through an enrolled account for Studio's view of that agent.
  app.route("/api/network/messages", networkMessagesRoutes({ bearerToken: deps.missionControlBearerToken ?? null }));
  // Its requests with anyone, read the same way.
  app.route("/api/network/requests", networkRequestsRoutes({ bearerToken: deps.missionControlBearerToken ?? null }));
  app.route("/api/network", networkRoutes({ bearerToken: deps.missionControlBearerToken ?? null }));
  // Slice Story View v0 — slice indexer + per-tab payload routes.
  app.route("/api/slices", slicesRoutes());
  // Living Notes Packet 2 (OPR.0.4.4.20) — composed-review read contract.
  app.route("/api/review", reviewRoutes());
  // OPR.0.4.6.02 C3 — the canonical non-rig-scoped terminal composer + the
  // rig-scoped thin alias (composes view=rig:<rigId>, delegates to the same
  // TerminalService; arch R1 / guard b1).
  app.route("/api/terminal", terminalRoutes({ bearerToken: deps.terminalBearerToken ?? null }));
  app.route("/api/rigs/:rigId/terminal", rigTerminalRoutes);
  // V0.3.1 slice 12 walk-item 1 — mission scope data layer
  // (aggregated mission metadata + slices filter; pairs with
  // useScopeMarkdown for README / PROGRESS content via /api/files/read).
  app.route("/api/missions", missionsRoutes());
  // UI Enhancement Pack v0 — files (item 3 + item 4) + progress (item 1B) routes.
  app.route("/api/files", filesRoutes());
  app.route("/api/progress", progressRoutes());
  app.route("/api/scope/audit", scopeAuditRoutes());
  // SCOPES VIEW (d64d2f5c): the store-direct TUI read.
  app.route("/api/scopes", scopesRoutes());
  // 51-08 A3 — usage series + top-N burn over usage_samples (one projection, CLI+HTTP).
  // MCP per-tool counts: rig mcp serve reports each call's tool, profile and outcome; counts only, kept here.
  app.route("/api/mcp/tool-calls", mcpToolCallRoutes({ db: () => deps.rigRepo.db }));
  app.route("/api/telemetry", telemetryRoutes({ db: () => deps.rigRepo.db,
    source: { hostId: getSelfHostId(), bootEpoch: deps.daemonBootEpoch ?? null } }));
  // OPR.0.4.4.19 FR-9 — scope approve: frontmatter stamp + audit row.
  app.route("/api/scope/approve", scopeApproveRoutes());
  app.route("/api/proof", proofRoutes());
  // Operator Surface Reconciliation v0 — steering composition + health summary.
  app.route("/api/steering", steeringRoutes());
  app.route("/api/health-summary", healthSummaryRoutes());
  app.route("/api/health", healthRoutes());
  app.route("/api/attention", attentionRoutes());
  app.route("/api/health-diagnosis", healthDiagnosisRoutes());
  // S10 — gateway subsystem admin (slack enable/disable with the seeding rule preserved).
  // A shared Slack app's relay carries the token `rig host pair` issued: this daemon's auth bearer.
  app.route(
    "/api/gateway",
    gatewayRoutes({
      relayBearerToken: deps.missionControlBearerToken ?? null,
      relayInboundHandler: deps.relayInboundHandler,
    }),
  );
  app.route("/api/rigs/:rigId/env", envRoutes());
  app.route("/api/restore-check", restoreCheckRoutes);
  // Slice 09 (OPR.0.3.2.9) — rig-policy bindings (operator context mode).
  // Same operator-bearer posture as mission-control; HG-SAFE preserved.
  app.route(
    "/api/rig-mode",
    rigModeRoutes({ bearerToken: deps.missionControlBearerToken ?? null }),
  );

  app.all("/api/*", async (c, next) => {
    if (c.req.path === "/api") return next();
    return c.json({ error: "not_found", path: c.req.path }, 404);
  });

  const uiDistDir = deps.uiDistDir ?? resolveDefaultUiDistDir();
  const uiIndexPath = nodePath.resolve(uiDistDir, "index.html");
  const hasUiBundle = !!uiDistDir && fs.existsSync(uiIndexPath);
  let studioNoticeShown: AppDeps["studioEntry"];

  app.get("*", (c) => {
    const requestPath = c.req.path;

    if (requestPath === "/healthz" || requestPath.startsWith("/api/")) {
      return c.notFound();
    }

    if (deps.webUiEnabled !== true) {
      c.header("X-OpenRig-Web-UI", "off");
      return c.text(WEB_UI_OFF_MESSAGE, 404);
    }

    // Whether this computer asked: the request's TCP peer, never its Host header, which the client writes. A local proxy
    // relaying someone else's request adds a forwarding header, so it isn't this computer. Nor is an in-process request,
    // which has no socket.
    const socket = (c.env as { incoming?: { socket?: { remoteAddress?: string; localPort?: number } } } | undefined)?.incoming?.socket;
    const thisComputer = fromThisComputer(c);
    const { search, port } = new URL(c.req.url);

    // The classic UI has its own address and is served only to this computer.
    if (requestPath === "/classic" || requestPath.startsWith("/classic/")) {
      if (!thisComputer) return c.text(classicUiLocalOnlyMessage(socket?.localPort ?? port), 403);
      if (requestPath === "/classic") return c.redirect(`/classic/${search}`, 302);
      if (!hasUiBundle) return c.notFound();
      const filePath = requestPath.slice("/classic".length);
      const requestedFile = safeResolveUiPath(uiDistDir, filePath);
      // index.html goes out below, with the token, whichever address names it.
      if (requestedFile && requestedFile !== uiIndexPath && fs.existsSync(requestedFile) && fs.statSync(requestedFile).isFile()) {
        return fileResponse(requestedFile);
      }
      if (isUiAssetRequestPath(filePath)) return c.notFound();
      return c.html(classicUiIndex());
    }

    if (!thisComputer) return c.text(WEB_UI_NOT_SERVED_HERE_MESSAGE, 404);

    if (deps.studioEntry) {
      const location = deps.studioEntry.url && studioEntryLocation(c.req.url, deps.studioEntry.url);
      const local = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(c.req.url).hostname);
      if (local) {
        if (deps.studioEntry.state === "ready" && location) {
          // What Core changed to get Studio ready is shown once, with a link on; later visits go straight there. /healthz keeps it.
          if (!deps.studioEntry.notice || studioNoticeShown === deps.studioEntry) return c.redirect(location, 302);
          studioNoticeShown = deps.studioEntry;
          return c.html(html`<!doctype html><meta charset="utf-8"><title>OpenRig Studio</title><p>${deps.studioEntry.notice}</p><p><a href="${location}">Open Studio</a></p>`);
        }
        // A retry's start still carrying the last failure's reason shows that failure, so the page doesn't flip between tries.
        return c.text(deps.studioEntry.state === "stopping"
          ? "Studio is stopping. Reload after OpenRig starts again."
          : deps.studioEntry.state === "failed" || deps.studioEntry.reason
          ? (deps.studioEntry.notice ? `${deps.studioEntry.notice}\n` : "") + (deps.studioEntry.reason
            ? `Studio is unavailable. ${deps.studioEntry.reason}${deps.studioEntry.command ? `\nRun: ${deps.studioEntry.command}` : ""}`
            : "Studio is unavailable. See the daemon log.")
          : (deps.studioEntry.notice ? `${deps.studioEntry.notice}\n` : "") + "Studio is starting. Reload this page shortly.", 503);
      }
      // A loopback peer naming another host (something in between forwarded it) isn't sent on to Studio and gets no page here.
      return c.text(WEB_UI_NOT_SERVED_HERE_MESSAGE, 404);
    }

    // No packaged Studio (a source checkout, say): the classic UI at the same path.
    return hasUiBundle ? c.redirect(`/classic${requestPath}${search}`, 302) : c.notFound();
  });

  /** The classic UI's index.html with the terminal token added, as the UI expects. */
  function classicUiIndex(): string {
    const indexHtml = fs.readFileSync(uiIndexPath, "utf-8");
    const tokenScript = deps.terminalBearerToken
      ? `<script>if(!window.localStorage.getItem("openrig.terminalBearerToken"))window.localStorage.setItem("openrig.terminalBearerToken",${JSON.stringify(deps.terminalBearerToken)})</script>`
      : "";
    return tokenScript ? indexHtml.replace("</head>", `${tokenScript}</head>`) : indexHtml;
  }

  return app;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _lastInjectWebSocket: ((server: any) => void) | null = null;
let _lastWebSocketShutdown: WebSocketShutdown | null = null;

/** The daemon's WebSocket side of shutdown: close the clients (connections phase), then await the terminals' cleanup. */
export interface WebSocketShutdown {
  closeWebSocketConnections: () => Promise<void>;
  closeTerminalSessions: () => Promise<void>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createAppWithWebSocket(deps: AppDeps): { app: Hono; injectWebSocket: (server: any) => void } & WebSocketShutdown {
  deps.enableNodeWebSocket = true;
  _lastInjectWebSocket = null;
  _lastWebSocketShutdown = null;
  const app = createApp(deps);
  const none = async () => {};
  // createApp sets it; the cast keeps TypeScript from reading the reset above as its only value.
  const shutdown = _lastWebSocketShutdown as WebSocketShutdown | null;
  return { app, injectWebSocket: _lastInjectWebSocket ?? (() => {}),
    closeWebSocketConnections: shutdown?.closeWebSocketConnections ?? none,
    closeTerminalSessions: shutdown?.closeTerminalSessions ?? none };
}
