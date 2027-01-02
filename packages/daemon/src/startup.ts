import { readClaudeDenyInsteadOfPromptingForLaunch } from "./domain/claude-permission-rules.js";
import { coreLeaveOutSkills } from "./domain/plugin-vendor-service.js";
import { applySeatRenameConfigMove } from "./domain/seat-rename-config.js";
import { appSkillsOf } from "./domain/studio-app-skills.js";
import { HookBridge } from "./domain/hook-bridge.js";
import { roleMcpReader } from "./domain/role-mcp.js";
import { durableNodeExecutable } from "./domain/durable-node-executable.js";
import { ompSeatLocation } from "./domain/omp-seat-location.js";
import { claudeSeatSkillPathsForNode, seatSkillPathsForNode } from "./domain/seat-skill-storage.js";
import { beginStartupPhase, recordStartupPhase } from "./domain/startup-phase-timing.js";
import { RunnerChannel } from "./domain/runner-channel.js";
import { ActivityGrantStore } from "./domain/activity-grants.js";
import { judgeContextGrantDelivery, runnerGrantIssuer } from "./domain/runner-grant-launch.js";
import { piAccountStateRoot } from "./domain/pi-account-state.js";
import { SeatColdStarter } from "./domain/seat-cold-start.js";
import { readSeatOnDemand } from "./domain/seat-standby.js";
import { StandbySends } from "./domain/standby-send.js";
import { EnvironmentStartup } from "./domain/environment-startup.js";
import { EnvironmentPlatform } from "./domain/environment-platform.js";
import { OpenShellDriver } from "./adapters/openshell-driver.js";
import { isBoundTerminalSeat } from "./domain/terminal-seat.js";
import { seatRuntimeHomeBySession, codexObservationHomeForSession, seatAccountHome, effectiveRuntimeHome, type HomeRuntime, type CodexObservationHomeCache } from "./domain/seat-runtime-home.js";
import { recheckHeldNotices, recordedRecoveryInability, reportPreparationFailure, reportRestoreDeliveryFailure, reportRestoreUptakeUnknown, seatNameCarried, settleCompactionNotices, settleRestoreUptakeNotice, wireCompactionNoticeSeatRemoval } from "./domain/compaction-restore-notice.js";
import { readPlatformEnv } from "./domain/platform-env.js";
import { ClaudeTokenUsage, claudeTokenUsageReader } from "./domain/provider/claude-token-usage.js";
import type { ClaudeTokenIdentity } from "./domain/provider/provider-types.js";
import { TerminalPolicyStore } from "./domain/terminal-policy.js";
import { daemonDatabaseWarnings } from "./daemon-db-path.js";
import { physicalSessionName } from "./domain/session-registry.js";
import { WakeGate, recordWatchdogWakes, wakeSeatResolver } from "./domain/wake-gate.js";
import { ProviderHoldsStore, WakeAttemptsStore, providerHoldReader, wakeDecisionReader } from "./domain/wake-records.js";
import { ProviderHoldReconciler, providerHoldSeedSeats } from "./domain/provider-hold-reconciler.js";
import { makeWatchdogDeliver, remoteSeatOfTarget, watchdogQueueWriters } from "./domain/watchdog-delivery.js";
import { fileURLToPath } from "node:url";
import { discoverTailscaleSelfNames } from "./middleware/browser-boundary.js";
import { configureShadowCapture } from "./domain/shadow-capture.js";
import { SeatDeliveryGuard, resolveAddressedLastRecordedGeneration, resolveAddressedOccupantGeneration, resolveGuardTarget, watchdogTargetNameCarried } from "./domain/seat-delivery-guard.js";
import { CLAUDE_PLUGIN_DIRS_ENV, includesPluginDir, seatCodexCorePluginDir, sideloadOffSkillReads, vendoredCorePluginDir } from "./domain/claude-core-plugin-env.js";
import { CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE, claudeActivityRelayPath, deriveRelayEvents } from "./domain/claude-activity-hooks.js";
import { withClaudeLaunchTelemetry, withoutClaudeLaunchTelemetry, type ClaudeLaunchTelemetry } from "./adapters/claude-launch-telemetry.js";
import { makePermissionPromptReader, permissionAlertDelayState, queueRecoveryOwnersAmong, queueRecoveryOwnsWake, resolveWakeRetryCap, resolveWakeRetryIntervalSeconds } from "./domain/queue-wake-ladder.js";
import { HealthPolicyStore } from "./domain/health-policy.js";
import { HealthCheckpointSource } from "./domain/health-checkpoints.js";
import { PassiveCeremonySource } from "./domain/health-passive-ceremony.js";
import { HealthDiagnosisService } from "./domain/health-diagnosis.js";
import { readHealthArtifact, healthAuthority, healthHumanReadiness } from "./domain/health-context.js";
import type { Hono } from "hono";
import type Database from "better-sqlite3";
import type { ArgvExecFn, ExecFn } from "./adapters/tmux.js";
import type { CmuxTransportFactory } from "./adapters/cmux.js";
import { createDb } from "./db/connection.js";
import { startWalCheckpointer, type WalCheckpointer } from "./db/wal-checkpointer.js";
import { createWakeRecovery, type WakeRecovery } from "./domain/wake-recovery.js";
import { migrate } from "./db/migrate.js";
// P8: apply the CANONICAL migration list — the single source of truth (db/all-migrations.ts),
// never an inline copy that can drift out of sync with the daemon's schema.
import { ALL_MIGRATIONS } from "./db/all-migrations.js";
import { clearOrphanedRequestChoices } from "./domain/queue-erasure.js";
import { RigRepository } from "./domain/rig-repository.js";
import { SessionRegistry } from "./domain/session-registry.js";
import { deriveCanonicalSessionName, isHumanSeatSessionRef, parseSessionName } from "./domain/session-name.js";
import { resolveExternal } from "./domain/gateway/external-admission.js";
import { makeQueueRecordingCheck, makeTopologyDestinationCheck } from "./domain/queue-destination-check.js";
import { loadHumanRegistry, resolveRegisteredHumanAddress } from "./domain/gateway/human-registry.js";
import { personNotifier } from "./domain/model-divergence/notify-person.js";
import { readRosters } from "./domain/rosters.js";
import { recordedSuccessorNotice } from "./domain/destination-successor.js";
import { EventBus } from "./domain/event-bus.js";
import { NodeLauncher } from "./domain/node-launcher.js";
import { TmuxOptionDefaultsApplier } from "./domain/tmux-option-defaults.js";
import { TmuxAdapter } from "./adapters/tmux.js";
import { PsmuxAdapter } from "./adapters/psmux.js";
import { setDaemonTmuxAttachCommand, setDaemonTmuxControl, setDaemonTmuxServer, tmuxServerArgs } from "./adapters/tmux-server.js";
import { wireTerminalReachability } from "./domain/terminal-server-seats.js";
import { hostHoldFromEnv } from "./domain/host-hold.js";
import { selectTmuxServer, type TmuxServerMode } from "./domain/tmux-server-selection.js";
import { CmuxAdapter } from "./adapters/cmux.js";
import { execArgvCommand, execCommand, execShellCommand, execTmuxCommand } from "./adapters/tmux-exec.js";
import { tmuxControlExec } from "./adapters/tmux-control.js";
import { boundedProbeExec } from "./adapters/bounded-probe-exec.js";
import { execPreflightCommand } from "./adapters/preflight-exec.js";
import { createCmuxCliTransport } from "./adapters/cmux-transport.js";
import { SnapshotRepository } from "./domain/snapshot-repository.js";
import { CheckpointStore } from "./domain/checkpoint-store.js";
import { SnapshotCapture } from "./domain/snapshot-capture.js";
import { RestoreOrchestrator, type RestoreOrchestratorDeps } from "./domain/restore-orchestrator.js";
import { createDesiredClaudeActivityHooksReader } from "./domain/desired-claude-activity-hooks.js";
import { ClaudeManagedLaunch } from "./domain/claude-managed-launch.js";
import { seatStartExecutable } from "./domain/claude-launch-record.js";
import { folderPresent } from "./domain/cwd-resolution.js";
import { ClaudeResumeAdapter } from "./adapters/claude-resume.js";
import { CodexResumeAdapter } from "./adapters/codex-resume.js";
import { codexDaemonSupportProbe } from "./domain/codex-daemon-support.js";
import { claudeConfigRootFor, daemonClaudeConfigDir, declaredRuntimeHomes, seatRuntimeHome } from "./domain/seat-runtime-home.js";
import { readWatchdogUsageLimitState } from "./domain/watchdog-usage-limit.js";
import { seatRuntimeDir } from "./domain/seat-runtime-dir.js";
import { codexNetworkDefaultReader, readCodexHookList } from "./domain/codex-network-default.js";
import { codexUsageReader } from "./domain/provider/codex-usage-reader.js";
import { CodexUsageWindows } from "./domain/provider/codex-usage-windows.js";
import { ProviderAccountReadingsStore } from "./domain/provider/provider-account-readings.js";
import { claudeAuthStatusReader } from "./domain/provider/claude-auth-status-reader.js";
import { ClaudeUsageWindows, latestClaudeWindowSamples } from "./domain/provider/claude-usage-windows.js";
import { prepareCodexSeatFolder, prepareCodexTeamWorkspace } from "./domain/codex-team-workspace.js";
import { resolveCodexGitAddDirs } from "./domain/codex-git-add-dirs.js";
import { PiResumeAdapter } from "./adapters/pi-resume.js";
import { OmpResumeAdapter } from "./adapters/omp-resume.js";
import { OmpTuiResumeAdapter } from "./adapters/omp-tui-resume.js";
import { OmpTuiRuntimeAdapter } from "./adapters/omp-tui-runtime-adapter.js";
import { OmpSeatLauncher } from "./adapters/omp-seat-launch.js";
import { contextUsageDirectory, telemetrySidecarPath } from "./domain/telemetry-state-paths.js";
import { OMP_PROVIDER_ENV_VARS, OMP_PROVIDER_EXTRA_ENV_VARS } from "./adapters/pi-runner-protocol.js";
import { RigSpecExporter } from "./domain/rigspec-exporter.js";
import { PodRepository } from "./domain/pod-repository.js";
import { RigSpecPreflight } from "./domain/rigspec-preflight.js";
import { RigInstantiator } from "./domain/rigspec-instantiator.js";
import { otherHomeSessionNotice, Reconciler, startupServerMismatchNote, type ReconcileResult } from "./domain/reconciler.js";
import { PackageRepository } from "./domain/package-repository.js";
import { InstallRepository } from "./domain/install-repository.js";
import { InstallEngine } from "./domain/install-engine.js";
import { InstallVerifier } from "./domain/install-verifier.js";
import { BootstrapRepository } from "./domain/bootstrap-repository.js";
import { RuntimeVerifier } from "./domain/runtime-verifier.js";
import { RequirementsProbeRegistry } from "./domain/requirements-probe.js";
import { ExternalInstallPlanner } from "./domain/external-install-planner.js";
import { ExternalInstallExecutor } from "./domain/external-install-executor.js";
import { PackageInstallService } from "./domain/package-install-service.js";
import { BootstrapOrchestrator } from "./domain/bootstrap-orchestrator.js";
import { routeBundleContents } from "./domain/bundle-content-routing.js";
import { TmuxDiscoveryScanner } from "./domain/tmux-discovery-scanner.js";
import { SessionFingerprinter } from "./domain/session-fingerprinter.js";
import { SessionEnricher } from "./domain/session-enricher.js";
import { DiscoveryRepository } from "./domain/discovery-repository.js";
import { DiscoveryCoordinator } from "./domain/discovery-coordinator.js";
import { ClaimService } from "./domain/claim-service.js";
import { SelfAttachService } from "./domain/self-attach-service.js";
import { RigLifecycleService } from "./domain/rig-lifecycle-service.js";
import { RigExpansionService } from "./domain/rig-expansion-service.js";
// TODO: AS-T12 — migrate to pod-aware bundle source resolver
import { LegacyBundleSourceResolver as BundleSourceResolver } from "./domain/bundle-source-resolver.js";
import { PodBundleSourceResolver } from "./domain/bundle-source-resolver.js";
import { PsProjectionService } from "./domain/ps-projection.js";
import { SeatActivityService } from "./domain/seat-activity-service.js";
import { restoredRunnerHookEvidence, restoredUsageLimitEvidence } from "./routes/activity.js";
import { readProcessTableCensusNow } from "./domain/process-table.js";
import { claudeDialogHeldByCurrentProcess, readClaudeSelfReportEvidence, verifiedSelfReportPid, type SharedLegacyCollectorCheck } from "./adapters/claude-code-adapter.js";
import { replaceFile } from "./adapters/replace-file.js";
import { stageCodexActivityRelay } from "./adapters/codex-activity-relay.js";
import { SeatStructuralActivityService } from "./domain/seat-structural-activity-service.js";
import { attachDraftHeldReoffer } from "./domain/draft-held-reoffer.js";
import { deriveSelfHostIdSource, SeatIdentityReconciler, reconcileSelfHostIdentity } from "./domain/seat-identity-reconciler.js";
import { SeatIdentityStore, SelfHostIdentityStore } from "./domain/seat-identity-store.js";
import { DaemonLifecycleStore } from "./domain/daemon-lifecycle-store.js";
import { createHash, randomUUID } from "node:crypto";
import { homeInstanceId } from "./home-instance-id.js";
import { getSelfHostId as getSelfHostIdNow, resolvesToLocalHost, setSelfHostId, setSelfHostIdSource } from "./domain/hosts/fanout-contract.js";
import { makeIdleLeadNoticePolicy } from "./domain/policies/idle-lead-notice.js";
import { idleLeadNoticeDeps } from "./domain/idle-lead-records.js";
import { SENDER_IDENTITY_HEADER } from "./routes/require-sender-identity.js";
import { OPENRIG_SENDER } from "./lib/pane-envelope.js";
import { UpCommandRouter } from "./domain/up-command-router.js";
import { RigTeardownOrchestrator } from "./domain/rig-teardown.js";
import { ResumeMetadataRefresher } from "./domain/resume-metadata-refresher.js";
import { observeCodexPaneProcess, observeClaudePaneStartedAt, listNativeProcessesOrThrow, listNativeProcesses } from "./domain/native-process-lineage.js";
import { TranscriptStore } from "./domain/transcript-store.js";
import { resumeRunningTranscriptCaptures, wireTranscriptCaptureStops } from "./domain/transcript-capture.js";
import { makeLivePermissionPromptReader, probeSessionActivity, SessionTransport, inspectComposerInput, draftDeliveryAllows, readDraftDeliverySetting, sendReceipt, type SendResult } from "./domain/session-transport.js";
import { AgentActivityStore, seatSignedOut } from "./domain/agent-activity-store.js";
import { nodeExecutorConfirmedStopped, readCurrentSeatActivity, readSeatActivityAsRigPs } from "./domain/node-inventory.js";
import { HistoryQuery } from "./domain/history-query.js";
import { AskService } from "./domain/ask-service.js";
import { WakeResolveService, WAKE_SESSIONS_SQL } from "./domain/wake-resolve-service.js";
import type { WakeSessionRow } from "./domain/wake-resolver.js";
import { ChatRepository } from "./domain/chat-repository.js";
import { StreamStore } from "./domain/stream-store.js";
import { StreamIntakeCoordinator } from "./domain/stream-intake.js";
import { SlowOpRecorder, type SlowOperationInstrumentation } from "./domain/slow-op-recorder.js";
import { readSlowOpRetention } from "./domain/slow-op-retention-settings.js";
import { configureSyncSiteRecorder } from "./domain/sync-site-wrap.js";
import { RequestPhaseObserver } from "./domain/request-phase-observer.js";
import { QueueRepository, isBlockerLive, type QueueDestinationAdvisory, type QueueDestinationAdvisoryContext } from "./domain/queue-repository.js";
import { issuedConversationTeaching, selfRoutedConversationTeaching } from "./domain/gateway/destination-resolver.js";
import { describeDefaultReceiver, KERNEL_OPERATOR_SESSION, permissionDeciderFor } from "./domain/default-receiver.js";
import { createLastConversationMessageAt } from "./domain/live-conversation-signal.js";
import { readReceivingAgentSetting } from "./domain/queue-owner.js";
import { createWorkflowFrontierPredicate } from "./domain/workflow-frontier-guard.js";
import { InboxHandler } from "./domain/inbox-handler.js";
import { HELD_SENDER_NOTICE_PREFIX, OutboxHandler } from "./domain/outbox-handler.js";
import { ProjectClassifier } from "./domain/project-classifier.js";
import { ClassifierLeaseManager } from "./domain/classifier-lease-manager.js";
import { ClassificationAttemptLedger } from "./domain/classification-attempts.js";
import { ViewProjector } from "./domain/view-projector.js";
import { wireViewEventBridge } from "./domain/view-event-bridge.js";
import { WatchdogJobsRepository } from "./domain/watchdog-jobs-repository.js";
import { WatchdogAutoRegistration } from "./domain/watchdog-auto-registration.js";
import { WatchdogHistoryLog } from "./domain/watchdog-history-log.js";
import {
  formatWatchdogDeliveryMessage,
  WatchdogPolicyEngine,
} from "./domain/watchdog-policy-engine.js";
import { WatchdogScheduler } from "./domain/watchdog-scheduler.js";
import { projectedNextFire } from "./domain/watchdog-due.js";
import { SeatReaperService } from "./domain/seat-reaper-service.js";
import { deriveResumeToken } from "./domain/resume-token-capture.js";
import { KeepAliveSupervisor } from "./domain/keep-alive-supervisor.js";
import {
  ContinuityPolicyMaterializer,
  createContinuityCutoverBaton,
  findClaudeTranscriptByToken,
  recordManagedWidthReceipt,
} from "./domain/continuity-policy-materializer.js";
import { WorkflowRuntime } from "./domain/workflow-runtime.js";
import { resolveWorkflowHumanDestination } from "./domain/workflow-human-destination.js";
import { makeWorkflowKeepalivePolicy } from "./domain/policies/workflow-keepalive.js";
import { makeIdleGateQitemPolicy } from "./domain/policies/idle-gate-qitem.js";
import { makeParkedOwnerConsumerPolicy, makeRigAnchor, PARKED_OWNER_POLICY_NAME, parkedOwnerSpecYaml, rigFromAnchor } from "./domain/policies/parked-owner-consumer.js";
import { makeSeatPoolPolicy, type SeatReminder } from "./domain/policies/seat-pool.js";
import { SeatPoolSlotsRepository } from "./domain/seat-pool-slots.js";
import { escalateUnclaimedReminder } from "./domain/parked-owner-escalation.js";
import { missedDutyNoticeRetry, recordMissedDuty } from "./domain/watchdog-missed-duty.js";
import { makeSeatPoolExecutor, readSeatPoolDispatchWindow, readSeatPoolHold, seatPoolQueueEffects, type SeatPoolStateReads } from "./domain/seat-pool-executor.js";
import { armSeatPoolOnLaunch, reconcileSeatPoolsAtStartup, seatPoolArming, seatPoolNotArmedText } from "./domain/seat-pool-registration.js";
import { DeclaredWatchdogs } from "./domain/declared-watchdogs.js";
import { runSeatPoolDispatchGuard } from "./domain/seat-pool-dispatch-guard.js";
import { SeatLifecycleService } from "./domain/seat-lifecycle-service.js";
import { convergeOp } from "./domain/topology-converge.js";
import { diagnoseRigParked, diagnoseSeatParked } from "./domain/parked-query.js";
import { SpecReviewService } from "./domain/spec-review-service.js";
import { SpecLibraryService } from "./domain/spec-library-service.js";
// Phase 3a slice 3.3 — plugin discovery service.
import { PluginDiscoveryService } from "./domain/plugin-discovery-service.js";
// Slice 28 Checkpoint C-3 — skill-library discovery (SC-29 #11 cumulative).
import { SkillLibraryDiscoveryService } from "./domain/skill-library-discovery.js";
import { ContextPackLibraryService } from "./domain/context-packs/context-pack-library-service.js";
import { openRigContextLibraryRoots } from "./domain/instance-initialization.js";
import { runningShippedContextPacksRoot } from "./domain/builtin-startup-files.js";
import { resolveSystemWorld } from "./domain/system-world.js";
import { AgentImageLibraryService } from "./domain/agent-images/agent-image-library-service.js";
import { SnapshotCapturer } from "./domain/agent-images/snapshot-capturer.js";
import { SettingsStore as ContextPackSettingsStore } from "./domain/user-settings/settings-store.js";
import { WhoamiService } from "./domain/whoami-service.js";
import { NodeCmuxService } from "./domain/node-cmux-service.js";
import { createAppWithWebSocket, type AppDeps } from "./server.js";
import { ProviderServiceImpl } from "./domain/provider/provider-service-impl.js";
import { collectClaudeSignalsFromProviderUsageDirectory } from "./domain/provider/claude-usage-reader.js";
import { legacyProviderUsageDirectory, providerUsageDirectory } from "./domain/telemetry-state-paths.js";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
// Slice 11 (release-0.3.1 workflow-spec-folder-discovery) — adds
// status + error_message columns to workflow_specs so the scanner
// can record diagnostic rows. SC-29 #10 declared verbatim in commit body.
import { RigModeStore } from "./domain/rig-mode/rig-mode-store.js";
import { OperatingPostureService, configuredCatalogPath } from "./domain/rig-mode/operating-posture.js";
import { MissionControlActionLog } from "./domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "./domain/mission-control/mission-control-write-contract.js";
import { MissionControlReadLayer } from "./domain/mission-control/mission-control-read-layer.js";
import {
  MissionControlFleetCliCapability,
  makeLocalCliCapabilityProbe,
} from "./domain/mission-control/mission-control-fleet-cli-capability.js";
import { MissionControlAuditBrowse } from "./domain/mission-control/audit-browse.js";
import { MissionControlNotificationDispatcher } from "./domain/mission-control/notification-dispatcher.js";
import { notificationAdapterFromEnv } from "./domain/mission-control/notification-adapter-from-env.js";
import { OPENRIG_HOME, userHome } from "./openrig-compat.js";
import { homeIsolationAdvisory } from "./domain/home-isolation.js";
import { CodexConfigChanges } from "./domain/codex-config-changes.js";
import { materializeBuiltinPolicyReference } from "./domain/builtin-policy-reference.js";
import { withCommunityHarnessResolver, withCommunityHarnesses } from "./adapters/community-harness-runtime-adapter.js";
import { ensureActivityHookToken, writeActivityEndpointFile, deriveActivityUrl, readActivityEndpointFile } from "./domain/activity-endpoint.js";
import { recoverSeatSkillAttempts } from "./domain/seat-skill-apply.js";
import { restoreExistingRigUnattended } from "./domain/existing-rig-restore.js";
import { lstatLinkInfo } from "./domain/restore-guidance.js";
import { managedBlockRecords } from "./domain/managed-block-records.js";
import { noticeHarnessNotStarted } from "./domain/harness-not-started-notice.js";
import { watchOperatorDown } from "./domain/operator-down-notice.js";
import { seatFreshnessBeforeCompaction, seatFreshnessDelivered, tellRestoredSeat } from "./domain/seat-freshness.js";
import { readFootprintAnswer } from "./domain/footprint-choice.js";
import { noticeRosterReady } from "./domain/roster-ready-notice.js";
import {
  getCompatibleOpenRigPath,
  getDefaultOpenRigPath,
  getOpenRigHome,
  readOpenRigEnv,
} from "./openrig-compat.js";

interface DaemonOptions {
  /** Explicit confined listener; absent means guest activity is unavailable. */
  guestActivityPort?: number;
  dbPath?: string;
  /** S20 — the effective bind plan (mode/hosts/tailscaleDetected/ignoredRoutingHost),
   *  computed once in index.ts and exposed on /healthz so adoption gates verify
   *  listeners by binding evidence. Absent (tests/legacy) = healthz body unchanged. */
  bindPlan?: import("./domain/bind-plan.js").BindPlan;
  tmuxExec?: ExecFn;
  /** Optional shell-free tmux executor; the default unless tmuxExec is injected. */
  argvExec?: ArgvExecFn;
  cmuxExec?: ExecFn;
  cmuxFactory?: CmuxTransportFactory;
  cmuxTimeoutMs?: number;
  /** Test seam for the Rex terminal provider's `rex` CLI runs. */
  rexRun?: import("./domain/terminal/rex-transport.js").RexRun;
  tmuxOptionPlatform?: NodeJS.Platform;
  slowOpRecorder?: SlowOperationInstrumentation;
  /** Test seam: mutation-trace sink; production turns the trace on with
   *  `OPENRIG_MUTATION_TRACE=1`, riding the daemon's diagnostics path. */
  mutationTrace?: import("./domain/mutation-trace.js").MutationTraceSink;
  /**
   * PL-005 Phase B: bearer token for Mission Control write verbs.
   * When null, the auth-bearer-token middleware passes through (the
   * index.ts startup-side check ensures this is only valid when bound
   * on loopback). When set, the middleware enforces constant-time
   * comparison + 401 on missing/mismatch.
   */
  bearerToken?: string | null;
  /**
   * Terminal bearer token for live-terminal routes. Null means the
   * daemon bind posture is already trusted (loopback/tailnet), matching
   * the Mission Control auth boundary. Non-null enforces bearer auth on
   * terminal preview/transport/websocket routes.
   */
  terminalBearerToken?: string | null;
  /** Overrides the `ui.enabled` setting (tests). */
  webUiEnabled?: boolean;
}

interface DaemonResult {
  app: Hono;
  db: Database.Database;
  deps: AppDeps;
  contextMonitor: import("./domain/context-monitor.js").ContextMonitor;
  // OPR.0.4.3.21 — returned so index.ts can stop() it on graceful shutdown.
  eventLoopMonitor: import("./domain/event-loop-monitor.js").EventLoopMonitor;
  /** Started by index.ts once the daemon listens; stopped first on shutdown. */
  wakeRecovery: WakeRecovery;
  /** #3895: SQLite checkpoints on a worker thread; null for a memory database. index.ts stops it on shutdown. */
  walCheckpointer: WalCheckpointer | null;
  /** The provider credential names (never values) generic seats receive, from the same startup resolution. */
  providerCredentialNames: string[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  injectWebSocket: (server: any) => void;
  /** Shutdown: close the daemon's WebSocket clients, then await the terminal route's cleanup (server.ts). */
  closeWebSocketConnections: () => Promise<void>;
  closeTerminalSessions: () => Promise<void>;
}

const KNOWN_PROVIDER_AUTH_ENV = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  // The Claude-side counterpart of OPENAI_BASE_URL: a key or token issued by an
  // Anthropic-compatible gateway is only valid together with that gateway's
  // endpoint, so both must be able to reach the seat.
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  // OPR.0.4.6.PI1 FR-7 — Pi seat providers. Without these in the KNOWN set,
  // a daemon-launched Pi seat can never receive its provider key (the
  // pi-runner's own deny-by-default allowlist then has nothing to pass
  // through). Double opt-in preserved: the operator must still name each var
  // in recovery.provider_auth_env_allowlist. OpenRouter is the founder-ruled
  // preferred path (2026-07-06); zai/kimi-coding are the secondary natives;
  // minimax follows the same per-family pattern (one key var per native slug).
  "OPENROUTER_API_KEY",
  "ZAI_API_KEY",
  "KIMI_API_KEY",
  "MINIMAX_API_KEY",
  // Issue #194: the bearer token of a Codex Amazon Bedrock provider
  // (`env_key = "AWS_BEARER_TOKEN_BEDROCK"`). Still forwarded only when the
  // operator names it in recovery.provider_auth_env_allowlist.
  "AWS_BEARER_TOKEN_BEDROCK",
]);

// OMP seat providers, derived from the runner's OMP map so a key the runner
// can pass is always admissible. Admitted only into OMP seats' launch env;
// every other runtime keeps KNOWN_PROVIDER_AUTH_ENV above. Double opt-in is
// unchanged: the operator names each var, and the runner forwards only the
// declared provider's var.
// A provider whose key is scoped to one endpoint (a self-hosted LiteLLM proxy)
// contributes its base-URL variable too: admitting the key alone would hand the
// seat an unusable credential, so the pair travels together — the same pairing
// KNOWN_PROVIDER_AUTH_ENV makes for ANTHROPIC_BASE_URL / OPENAI_BASE_URL.
const OMP_PROVIDER_AUTH_ENV: Record<string, true> = Object.fromEntries(
  [
    ...Object.values(OMP_PROVIDER_ENV_VARS),
    ...Object.values(OMP_PROVIDER_EXTRA_ENV_VARS).flat(),
  ].map((name) => [name, true as const]),
);

/** Select configured provider credentials from the launch environment allowlist. */
export function collectAllowlistedProviderAuthEnv(
  raw: string | null | undefined,
  env: Record<string, string | undefined>,
  runtime?: "omp",
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const admitOmp = runtime === "omp";
  const out: Record<string, string> = {};
  for (const item of (raw ?? "").split(",")) {
    const name = item.trim();
    if (!name) continue;
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) continue;
    if (!KNOWN_PROVIDER_AUTH_ENV.has(name) && !(admitOmp && Object.hasOwn(OMP_PROVIDER_AUTH_ENV, name))) continue;
    const value = readPlatformEnv(env, name, platform);
    if (typeof value === "string" && value.length > 0) {
      out[name] = value;
    }
  }
  return out;
}

/** The credential names in a collected provider env, in KNOWN_PROVIDER_AUTH_ENV order. Base URLs and the OpenAI
 *  org/project ids aren't credentials; OMP-only extras never reach generic seats, so they aren't listed. */
export function providerAuthCredentialNames(env: Record<string, string>): string[] {
  return [...KNOWN_PROVIDER_AUTH_ENV].filter((name) => Object.hasOwn(env, name) && !name.endsWith("_BASE_URL")
    && name !== "OPENAI_ORG_ID" && name !== "OPENAI_PROJECT_ID");
}

/** Assemble the daemon services and runtime adapters using the selected installation assets. */
export async function createDaemon(opts?: DaemonOptions): Promise<DaemonResult> {
  // This daemon's own routes, once they exist: a watchdog reminder for another host's seat, and an idle lead notice for a
  // lead on another host, go through its queue create.
  let selfApp: Hono | null = null;
  // The account home even when HOME is empty (the shared rule in openrig-home.cjs): seats are launched with it.
  const daemonHome = userHome();
  const configuredCodexHome = process.env.CODEX_HOME || undefined;
  const configuredClaudeHome = process.env.CLAUDE_CONFIG_DIR;
  if (configuredCodexHome && !nodePath.isAbsolute(configuredCodexHome)) {
    throw new Error(`CODEX_HOME must be an absolute path for managed seats: ${configuredCodexHome}`);
  }
  const codexHome = configuredCodexHome || nodePath.join(daemonHome, ".codex");
  const claudeHome = daemonClaudeConfigDir(process.env, daemonHome);
  const homeIsolation = homeIsolationAdvisory({ openrigHome: OPENRIG_HOME, home: daemonHome, codexHome: configuredCodexHome });
  if (homeIsolation) console.warn(homeIsolation);
  // Only the explicit selection overrides a pane rc or the legacy PID-home
  // reader. The resolved default remains the writer/network-reader/session root.
  const dbPath = opts?.dbPath ?? ":memory:";
  const seatDbPath = dbPath === ":memory:" ? dbPath : nodePath.resolve(dbPath);
  const allowDbConflict = process.env.OPENRIG_ALLOW_DB_CONFLICT === "1";
  delete process.env.OPENRIG_ALLOW_DB_CONFLICT; // this boot only; never pass the go-ahead to seats
  const databaseWarnings = await daemonDatabaseWarnings(dbPath, OPENRIG_HOME,
    process.env.OPENRIG_DB === dbPath ? "OPENRIG_DB" : process.env.RIGGED_DB === dbPath ? "RIGGED_DB" : undefined,
    { conflictPolicy: new ContextPackSettingsStore().resolveOne("daemon.db_conflict").value as string,
      allowConflict: allowDbConflict });
  for (const warning of databaseWarnings) console.warn(`Warning: ${warning}`);
  const db = createDb(dbPath);
  const endMigrations = beginStartupPhase("migrations");
  migrate(db, ALL_MIGRATIONS);
  // A question's choices and tags an earlier Core's erasure left on its network receipt (a rollback, then this Core again).
  try {
    const cleared = clearOrphanedRequestChoices(db);
    if (cleared > 0) console.log(`[network] cleared the questions and tags of ${cleared} erased network request(s)`);
  } catch (error) {
    console.warn(`[network] couldn't clear erased network requests' questions: ${(error as Error).message}`);
  }
  const migrationsTiming = endMigrations();
  // #3895: from here on a worker thread takes the WAL checkpoints, so their fsyncs don't stop the event loop.
  const walCheckpointer = await startWalCheckpointer(db);

  // 51-09 increment 1 — establish the daemon's durable self-host identity at
  // boot (mint on first boot, reconcile thereafter). host.name is a display-only
  // CANDIDATE SEED (arch ruling cb19867f / DP4). Boot proceeds on a host.name
  // conflict (the stored id is kept and the conflict is surfaced loudly).
  const hostNameCandidate = new ContextPackSettingsStore().resolveOne("host.name").value as string;
  const selfHost = reconcileSelfHostIdentity(new SelfHostIdentityStore(db), {
    nowIso: new Date().toISOString(),
    hostNameCandidate,
  });
  // 51-09 increment 2 — publish the resolved self-host id so the read-through
  // (and, in increment 4, the queue-destination validator) resolve a request
  // addressed to THIS host's own id HOME, instead of dialing/validating it as a
  // remote/unknown host. Distinct spelling from the 'local' sentinel.
  setSelfHostId(selfHost.hostId);
  // Slice 14 §2c — derived from the SAME candidate the reconcile just used, so the two can never
  // disagree, and computed here rather than per request (see fanout-contract).
  setSelfHostIdSource(deriveSelfHostIdSource(selfHost.hostId, hostNameCandidate));

  // P7 — the daemon's LIFECYCLE record (distinct from the 059 identity record).
  // A new boot mints a fresh epoch, stamps started_at, and clears any prior run's
  // stopped_at/heartbeat. The heartbeat (index.ts post-bind) advances last-seen
  // while running; a clean shutdown (index.ts shutdown, AFTER stopping the timer)
  // stamps stopped_at for THIS epoch.
  const daemonLifecycleStore = new DaemonLifecycleStore(db);
  const daemonBootEpoch = randomUUID();
  daemonLifecycleStore.recordBoot(daemonBootEpoch, new Date().toISOString());

  const rigRepo = new RigRepository(db);
  const sessionRegistry = new SessionRegistry(db);
  const eventBus = new EventBus(db);
  // Slice 13: opted-in Claude seats' hook bridge (the launches read its preference; the transport routes through it).
  // A poll asks the seat's typing guard again whether it holds a queued message (the guard is attached below, before any
  // poll can arrive).
  const hookBridge = new HookBridge(db, { sameOccupant: (nodeId, a, b) => sessionRegistry.isSameOccupantByAdoption(nodeId, a, b), emit: (event) => { try { eventBus.emit(event); } catch { /* an unrecorded bridge event never fails delivery */ } },
    holds: (nodeId, admission) => tmuxAdapter.deliveryGuard?.holdsInput(nodeId, admission) ?? false,
    // A poll claims under the seat's delivery lease, the owner typed sends take, so it can't overtake a typed send.
    lease: (nodeId, fn) => tmuxAdapter.deliveryGuard ? tmuxAdapter.deliveryGuard.exclusive(nodeId, fn) : Promise.resolve(fn()),
    // A rig's delivery drain holds the bridge's automatic deliveries as it holds typed ones (#3270). Read only after
    // startup, by which time the queue below exists.
    // Only the drain: the bridge's poll reaches a live agent without tmux, so a tmux server that stopped answering
    // (#3315, a removed socket with the server alive) doesn't hold it.
    drained: (sessionName) => queueRepoInstance.deliveryDrains.drainHolds(sessionName) });
  const streamStore = new StreamStore(db, eventBus);
  // Explicit source opt-in only. No sink I/O until a separate drain request.
  const shadow = configureShadowCapture(process.env.OPENRIG_SHADOW_CAPTURE);
  const slowOpRecorder = opts?.slowOpRecorder ?? (dbPath === ":memory:"
    ? undefined
    : new SlowOpRecorder({
        logPath: nodePath.join(OPENRIG_HOME, "logs", "slow-operations.jsonl"),
        // daemon.slow_operations_max_bytes / _backups, read once here; a saved change applies at the next daemon start.
        ...readSlowOpRetention(new ContextPackSettingsStore()),
      }));
  // The migration interval ends before recorder setup; submit it only once the
  // normal nonblocking sink exists. A failed pre-recorder boot has no record.
  recordStartupPhase(slowOpRecorder, migrationsTiming);
  // The mutation trace is opt-in: a record of state-changing requests reaching
  // the daemon is a trace you turn on, not a standing audit log. When on, it
  // rides the recorder's bounded diagnostics path (recordDiagnostic and its
  // worker) instead of writing on the request thread.
  const mutationTrace = opts?.mutationTrace
    ?? (process.env.OPENRIG_MUTATION_TRACE === "1" ? slowOpRecorder : undefined);
  configureSyncSiteRecorder(slowOpRecorder);
  // Instrumentation wiring is observe-only: neither a throwing registration
  // call nor a throwing callback body (streamStore.emit) may abort createDaemon
  // or later wrapped work. Guard both boundaries.
  try {
    slowOpRecorder?.setDegradedHandler?.(({ reason, site }) => {
      try {
        streamStore.emit({
          sourceSession: "daemon@kernel",
          body: `slow-operation instrumentation degraded: ${reason} at ${site}`,
          hintType: "observation",
          hintUrgency: "high",
          hintTags: ["daemon", "slow-operation", "observability-degraded"],
        });
      } catch (error) {
        console.error("[slow-operation] degradation notification failed", error);
      }
    });
  } catch (error) {
    console.error("[slow-operation] setDegradedHandler registration failed", error);
  }
  // PL-004 Phase A revision (R1): topology-backed validateRig (queue-destination-check.ts has the rule).
  const topologyValidateRig = makeTopologyDestinationCheck({
    findRigsByName: (name) => rigRepo.findRigsByName(name),
    loadHumanRegistry: () => loadHumanRegistry(),
    db,
  });
  // Absence is only positive when the hosted roster surface was readable. Shared with the queue's wake classification.
  const rosterUnavailable = () => {
    const root = new ContextPackSettingsStore().resolveOne("workspace.root").value;
    if (typeof root !== "string" || !root) return true;
    const folder = nodePath.join(root, "rosters");
    try { fs.statSync(folder); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    return readRosters(folder).warnings.length > 0;
  };
  // Seat absence in positively known local topology is advice, never admission
  // authority. Keep every typed destination intact, including adopted aliases.
  const topologyDestinationAdvisory = (sessionRef: string, context?: QueueDestinationAdvisoryContext): QueueDestinationAdvisory | null => {
    const parsed = parseSessionName(sessionRef);
    if (isHumanSeatSessionRef(sessionRef) || parsed.kind !== "canonical") return null;
    const withSuccessor = (advisory: QueueDestinationAdvisory): QueueDestinationAdvisory => {
      if (advisory.status === "hosted") return advisory;
      let notice = "Recorded successor unknown: the topology root is unavailable.";
      try {
        const root = new ContextPackSettingsStore().resolveOne("topology.root").value;
        if (typeof root === "string" && root) notice = recordedSuccessorNotice(root, sessionRef);
      } catch { /* Keep the destination status and durable write when the ledger cannot be read. */ }
      return { ...advisory, message: `${advisory.message} ${notice}` };
    };
    const status = (value: "missing" | "archived" | "hosted" | "unknown", message: string) => withSuccessor({
      code: "destination_status" as const, status: value, destinationSession: sessionRef,
      availableDestinations: [] as string[], message,
    });
    try {
      // Physical spelling can belong to a different rig from its suffix (restore
      // preserves pinned names). Check registered and current binding names first.
      const exact = db.prepare(`SELECT DISTINCT node_id FROM (
        SELECT s.node_id FROM sessions s JOIN nodes n ON n.id = s.node_id
          JOIN rigs r ON r.id = n.rig_id WHERE s.session_name = ? AND r.archived_at IS NULL
        UNION ALL
        SELECT b.node_id FROM bindings b JOIN nodes n ON n.id = b.node_id
          JOIN rigs r ON r.id = n.rig_id WHERE b.tmux_session = ? AND r.archived_at IS NULL
      ) LIMIT 2`).all(sessionRef, sessionRef) as Array<{ node_id: string }>;
      if (exact.length === 1) return null;
      if (exact.length > 1) return status("unknown", `${sessionRef}: destination status unknown; multiple local seats have this exact address.`);
      const rigs = rigRepo.findUnarchivedRigsByName(parsed.rig);
      // Logical membership is also a cheap local query. Known seats need no
      // synchronous hosted-roster or human-registry reads.
      for (const rig of rigs) {
        if (db.prepare(`SELECT 1 FROM nodes WHERE rig_id = ? AND
          CASE WHEN instr(logical_id, '.') = 0 THEN logical_id
            WHEN instr(logical_id, '.') > 1 AND instr(logical_id, '.') < length(logical_id)
            THEN substr(logical_id, 1, instr(logical_id, '.') - 1) || '-' || substr(logical_id, instr(logical_id, '.') + 1)
          END = ? LIMIT 1`).get(rig.id, parsed.member)) return null;
      }
      // The callback runs after QueueRepository construction. A hosted member is
      // a valid queue reader even when it has no pane or wake trigger.
      if (queueRepoInstance.isHostedMember(sessionRef)) {
        return status("hosted", `${sessionRef} is a hosted member; it reads the queue when its owner starts a session. No pane is required. Send work as a queue item.`);
      }
      // A registered person's address, in any spelling the registry resolves, is the gateway's to deliver, as the resolver
      // classifies it: read before the conversation readings, so a person whose alias once routed work to itself isn't
      // told no wake is sent.
      const humans = loadHumanRegistry();
      if (humans.ok && resolveRegisteredHumanAddress(sessionRef, humans.entities)) return null;
      // An address issued to a person's own conversation (queue create --return-route auto) is right, not a missing seat:
      // that conversation reads its queue. Said as the resolver says it, with no successor notice (it isn't a seat).
      if (queueRepoInstance.isIssuedConversation(sessionRef)) {
        return { code: "destination_status" as const, status: "conversation" as const, destinationSession: sessionRef,
          availableDestinations: [] as string[],
          message: `${issuedConversationTeaching(sessionRef)} A direct send can't reach a conversation; send work there as a queue item.` };
      }
      // So is a conversation that named itself as its work's return route (a front-door conversation under the name its
      // person gave it). A known seat returned above, so a stopped seat never reaches here.
      if (queueRepoInstance.isSelfRoutedConversation(sessionRef)) {
        // A person's alias or a hosted member can route work to itself too, so with either registry unread it's unknown.
        if ((!humans.ok && humans.noHumans !== true) || rosterUnavailable()) return status("unknown", `${sessionRef}: destination status unknown; a destination registry is unavailable.`);
        return { code: "destination_status" as const, status: "conversation" as const, destinationSession: sessionRef,
          availableDestinations: [] as string[],
          message: `${selfRoutedConversationTeaching(sessionRef)} A direct send can't reach a conversation; send work there as a queue item.` };
      }
      if (rigs.length === 0) {
        if ((!humans.ok && humans.noHumans !== true) || rosterUnavailable()) return status("unknown", `${sessionRef}: destination status unknown; a destination registry is unavailable.`);
        const archived = db.prepare(`SELECT archived_at FROM rigs WHERE name = ? AND archived_at IS NOT NULL
          ORDER BY created_at DESC LIMIT 1`).get(parsed.rig) as { archived_at: string } | undefined;
        return archived
          ? status("archived", `Rig ${parsed.rig} is archived since ${archived.archived_at}; no live seat by this name on this daemon. The row keeps the exact destination.`)
          // A send from another machine already chose this one, so it isn't told to pass --host.
          : status("missing", `No local rig ${parsed.rig}; no live seat by this name on this daemon. The row keeps the exact destination.${
            context?.fromAnotherHost ? "" : " If this names another host, pass --host."}`);
      }
      const names = rigs.flatMap((rig) => db.prepare(`SELECT n.logical_id, s.session_name
        FROM nodes n LEFT JOIN sessions s ON s.id =
          (SELECT id FROM sessions WHERE node_id = n.id ORDER BY id DESC LIMIT 1)
        WHERE n.rig_id = ?`).all(rig.id) as Array<{ logical_id: string; session_name: string | null }>);
      const canonicalName = (logicalId: string) => {
        const dot = logicalId.indexOf(".");
        if (dot < 0) return `${logicalId}@${parsed.rig}`;
        return dot > 0 && dot < logicalId.length - 1
          ? deriveCanonicalSessionName(logicalId.slice(0, dot), logicalId.slice(dot + 1), parsed.rig) : null;
      };
      const availableDestinations = [...new Set(names.flatMap((entry) => [
        entry.session_name, canonicalName(entry.logical_id),
      ]).filter((destination): destination is string => !!destination && parseSessionName(destination).kind === "canonical"))].sort();
      if ((!humans.ok && humans.noHumans !== true) || rosterUnavailable()) return status("unknown", `${sessionRef}: destination status unknown; a destination registry is unavailable.`);
      return withSuccessor({
        code: "unmatched_destination_seat" as const,
        status: "missing" as const,
        destinationSession: sessionRef,
        availableDestinations,
        message: `No live seat by this name: '${sessionRef}' matches no session address of locally known rig '${parsed.rig}'. `
          + `Available destinations: ${availableDestinations.join(", ") || "(none)"}. `
          + "The row keeps the exact destination as typed; this warning does not guarantee pickup or delivery.",
      });
    } catch {
      return status("unknown", `${sessionRef}: destination status unknown; the topology or registry lookup is unavailable. The row keeps the exact destination.`);
    }
  };
  // PL-004 Phase A — shared coordination services. Constructed early so
  // both the queueRepo dep slot and inboxHandler can share one instance.
  // Transport is wired after SessionTransport instantiation below via
  // attachTransport().
  // A queue wake's end at the hook bridge goes on its own row's nudge record (#3270).
  // The wake gate is built below; a bridge's end only arrives once the daemon runs.
  let bridgeWakeGate: WakeGate | null = null;
  hookBridge.onEnd = (end) => {
    // Every deposit's end settles the wake attempt that deposited it, whatever path sent it.
    bridgeWakeGate?.bridgeEnded(end);
    if (end.auditPointer && /^(wake-intent-|guard-nudge-)/.test(end.outboxId)) queueRepoInstance.recordBridgedWakeEnd(end.auditPointer, end);
  };
  const queueRepoInstance = new QueueRepository(db, eventBus, {
    validateRig: topologyValidateRig,
    canRecordDestination: makeQueueRecordingCheck(topologyValidateRig),
    destinationAdvisory: topologyDestinationAdvisory,
    hostedRosterUnavailable: rosterUnavailable,
    // OPR.0.4.6.WF3 FR-6 — the frontier close-path guard's predicate,
    // INJECTED here (arch layering pin: the queue never imports the
    // workflow domain; startup wires them — the validateRig precedent).
    workflowFrontierPredicate: createWorkflowFrontierPredicate(db),
    // GHOST-STAGE (h): resolve the source seat's atom-B generation for the handoff-nudge Sent: line
    // (same injected-predicate layering — the queue never imports the session domain).
    resolveOccupantGeneration: (sessionName) => sessionRegistry.currentOccupantGenerationForSession(sessionName),
    isSenderSendable: (sender) => sessionRegistry.senderIsSendable(sender),
    resolveSessionAddresses: (sessionName) => sessionRegistry.sessionAddresses(sessionName),
    // #2575: a prompt-clear wake retry waits for a managed compaction's owed steps, as parked-owner reminders do.
    hasPendingPostCompactStage: (sessionName) => deps.compactionEnforcer?.hasPendingPostCompactStage(sessionName) ?? false,
    // A runner's permission ask its person answered goes to the receiving agent to decide, never to the requester itself.
    permissionDecider: (_ask, requester) => {
      const decider = permissionDeciderFor(db, requester);
      return decider?.session ? { session: decider.session, describe: describeDefaultReceiver(decider) } : null;
    },
  });
  // A machine out of room holds new automatic delivery to its agents outside the kernel (host-hold.ts).
  const hostHold = hostHoldFromEnv();
  // Read once before anything launches or delivers, so a machine that starts held is held from its first launch.
  if (hostHold.path) { await hostHold.refresh(); hostHold.start(); }
  if (hostHold.path) {
    const drains = queueRepoInstance.deliveryDrains;
    drains.attachHostHold(session => hostHold.holdsSession(session, s => drains.rigNameForSession(s)), () => hostHold.current() !== null);
    // Owed work is offered again once the hold lifts, as at a drain's END: the wake notices that waited go out now.
    hostHold.onClear(() => {
      void queueRepoInstance.offerPendingWakes(entry => entry.deliveryState === "pending")
        .catch(error => console.warn(`Host hold lifted: wake pass failed: ${error instanceof Error ? error.name : typeof error}`));
    });
  }
  // W1 (transactional closure): ONE OutboxHandler shared between the deps slot
  // (sender-side audit surface) and the queue repo's durable wake-intent
  // staging. Same `db`, so a stageWakeIntent() call inside a terminal
  // db.transaction commits atomically with the close + successor create.
  const outboxHandlerInstance = new OutboxHandler(db);
  const runnerChannel = new RunnerChannel(new ActivityGrantStore(db), outboxHandlerInstance, undefined, eventBus);
  queueRepoInstance.attachOutbox(outboxHandlerInstance);
  outboxHandlerInstance.reconcileAbandonedSending("watchdog-occurrence-");
  // A held row's sender notice the prior process was sending may have landed: it reads unknown, and isn't sent again (#48).
  outboxHandlerInstance.reconcileAbandonedSending(HELD_SENDER_NOTICE_PREFIX);
  // Reconcile only the prior process's claims, before transport/producers/timers can start new sends.
  let reconciledWakeIntents = 0;
  try {
    reconciledWakeIntents = queueRepoInstance.reconcileAbandonedWakeIntents();
  } catch (err) {
    console.warn(`wake-intent claim recovery: failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
  // OPR.0.7.0.13: a seat skill list attempt a previous process left mid-send becomes indeterminate, never resent. Like the
  // wake-intent claims above, it is settled before this process can start new attempts.
  try {
    const seatSkillAttempts = recoverSeatSkillAttempts(db);
    if (seatSkillAttempts) console.log(`seat skill list recovery: ${seatSkillAttempts} interrupted attempt(s) marked indeterminate, not resent`);
  } catch (err) {
    console.warn(`seat skill list recovery: failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
  // PL-004 Phase B — classifier lease manager. Constructed early so both
  // the leaseManager dep slot and project-classifier can share one instance.
  // isAlive is post-attached after whoami-service is constructed.
  const classifierLeaseManagerInstance = new ClassifierLeaseManager(db, eventBus);
  // PL-004 Phase B — view-projector. Constructed early so both the
  // viewProjector dep slot and the view-event-bridge can share one instance.
  const viewProjectorInstance = new ViewProjector(db, eventBus);
  // PL-004 Phase B R1 (closes guard BLOCKER 2): wire the view event bridge
  // so queue/inbox/project mutations emit view.changed for affected built-in
  // views. SSE consumers on /api/views/:name/sse now receive change events
  // when underlying state mutates.
  wireViewEventBridge(eventBus, viewProjectorInstance);

  // PL-004 Phase C — watchdog supervision tree. Repository + history-log
  // are constructed early; the policy engine + scheduler are constructed
  // after SessionTransport is available so the engine can wire delivery.
  const watchdogJobsRepoInstance = new WatchdogJobsRepository(
    db,
    undefined, // now (default clock)
    // GHOST-STAGE (e/Class-B): stamp the arming occupant's generation so a swap can drop its armed jobs.
    (sessionName) => sessionRegistry.currentOccupantGenerationForSession(sessionName),
  );
  queueRepoInstance.attachWatchdogJobsRepository(watchdogJobsRepoInstance);
  const watchdogAutoRegistration = new WatchdogAutoRegistration({
    db,
    jobsRepo: watchdogJobsRepoInstance,
    settingsStore: new ContextPackSettingsStore(),
    warn: (message) => console.warn(message),
  });
  sessionRegistry.setWatchdogRegistrationObserver(watchdogAutoRegistration);
  // Existing sessions predate the structural mint hook. Audit them at every
  // boot without creating jobs: additive coverage stays loud, core boot stays live.
  watchdogAutoRegistration.assertLiveSeatCoverage();
  const watchdogHistoryLogInstance = new WatchdogHistoryLog(db);

  // Select before reconciliation: a surviving old server must stay reachable
  // while a requested move to another server waits for those seats to stop.
  const tmuxSetting = new ContextPackSettingsStore().resolveOne("terminal.tmux_server");
  const { kernelAlreadyManaged, kernelBootSkipReason } = await import("./domain/kernel-boot.js");
  const tmuxSelection = opts?.tmuxExec || opts?.argvExec ? undefined : await selectTmuxServer({
    home: OPENRIG_HOME,
    mode: tmuxSetting.value as TmuxServerMode,
    // Only the setting's own default lets a new home isolate itself beside another home's seats; a value a person set wins.
    modeIsDefault: tmuxSetting.source === "default",
    // The boot below will create this home's kernel for the first time (the same skip the kernel boot reads).
    firstKernelBoot: kernelBootSkipReason(false) === null && !kernelAlreadyManaged(rigRepo),
    persist: dbPath !== ":memory:",
    registeredSessions: (db.prepare(`
      SELECT DISTINCT tmux_session AS name FROM bindings
      WHERE COALESCE(attachment_type, 'tmux') = 'tmux' AND tmux_session IS NOT NULL
      UNION SELECT s.session_name AS name FROM sessions s
      WHERE s.id = (SELECT latest.id FROM sessions latest WHERE latest.node_id = s.node_id
        ORDER BY datetime(latest.created_at) DESC, latest.rowid DESC LIMIT 1)
        AND s.status <> 'exited'
    `).all() as Array<{ name: string }>).map(row => row.name).filter(Boolean),
  });
  if (tmuxSelection?.note) console.warn(`[tmux] ${tmuxSelection.note}`);
  // An injected string exec keeps the shell path, so its fake sees every command. OPENRIG_TMUX_SHELL=1 keeps it too.
  const spawnedArgvExec = opts?.argvExec
    ?? (opts?.tmuxExec || (process.env.OPENRIG_TMUX_SHELL === "1" && process.platform !== "win32") ? undefined : execArgvCommand);
  // OPENRIG_TMUX_CONTROL=1 drives the real tmux through one control-mode client (tmux-control.ts); by default a client
  // is spawned per command. An injected exec is the test's own, and psmux has no control mode.
  const controlExec = spawnedArgvExec === execArgvCommand && process.platform !== "win32" && process.env.OPENRIG_TMUX_CONTROL === "1"
    ? tmuxControlExec(execArgvCommand, { serverArgs: tmuxSelection?.executionArgs }) : undefined;
  const argvExec = controlExec ?? spawnedArgvExec;
  // What `rig doctor` reads of it (GET /api/adapters/tmux/control): asked for, and what the server allows.
  setDaemonTmuxControl({ requested: process.env.OPENRIG_TMUX_CONTROL === "1", ...(controlExec ? { status: controlExec.status } : {}) });
  const tmuxAdapter = process.platform === "win32" && !opts?.tmuxExec
    ? new PsmuxAdapter(execCommand, undefined, argvExec, tmuxSelection?.executionArgs)
    : new TmuxAdapter(opts?.tmuxExec ?? (process.platform === "win32" ? execCommand : execTmuxCommand), undefined, argvExec, tmuxSelection?.executionArgs);
  // Inherit keeps the native execution environment; attachment metadata still names
  // its server for a new terminal. Isolated execution and attachment share a fixed socket.
  setDaemonTmuxServer(tmuxSelection?.serverArgs ?? (opts?.tmuxExec ? [] : tmuxServerArgs(process.env)), tmuxSelection);
  const deliveryGuard = new SeatDeliveryGuard(db, target => resolveGuardTarget(db, target));
  deliveryGuard.recoverActivation();
  /** The seat's typing guard is at queue-only (#3076). An unknown seat, or a guard that can't be read, is not: the
   *  guard's own level still holds OpenRig's input there. */
  const isQueueOnlyGuardSeat = (sessionName: string): boolean => {
    try {
      const target = resolveGuardTarget(db, sessionName);
      return !!target && deliveryGuard.queueOnly(target.nodeId);
    } catch { return false; }
  };
  tmuxAdapter.deliveryGuard = deliveryGuard;

  // Slice 15 — Seat-activity service for the `terminal-active` primitive.
  // Lives at module scope so the projection chain (PsProjectionService,
  // node-inventory enrichment) reads from one source. Default silence
  // window: 3s per slice 15 README. Per-seat silenceWindowSeconds from
  // AgentSpec.profile.activity is currently inert (the poller uses the
  // global default; per-seat windows are not wired to the live poll).
  const seatStructuralActivityService = new SeatStructuralActivityService(tmuxAdapter);
  const selfReportIdentities = new SeatIdentityStore(db);
  // Built further down; the permission reader uses it to enlarge a pane too small to read.
  let permissionReadTransport: SessionTransport | undefined;
  const seatActivityService = new SeatActivityService({
    tmux: tmuxAdapter,
    structuralActivity: seatStructuralActivityService,
    defaultWindowSeconds: 3,
    permissionPromptReader: makeLivePermissionPromptReader({
      tmuxAdapter,
      claudeInTmux: (sessionName) => {
        const context = sessionRegistry.findResumeContextByName(sessionName);
        return context?.runtime === "claude-code"
          && sessionRegistry.getBindingForNode(context.nodeId)?.attachmentType === "tmux";
      },
      binding: (sessionName) => {
        const context = sessionRegistry.findResumeContextByName(sessionName);
        return context ? sessionRegistry.getBindingForNode(context.nodeId) : null;
      },
      transport: () => permissionReadTransport,
    }),
    permissionPromptChanged: (sessionName, confirmed, runtime, verified) => {
      const latest = agentActivityStore.getLatestForNode({ sessionName });
      // The record keeps whether the prompt was seen: an unverified confirmation still holds input as needs_input, and isn't a
      // wait the person answered (AgentActivityStore.endedPersonWaits).
      agentActivityStore.recordHookEvent({ sessionName, runtime, generation: latest?.generation,
        hookEvent: confirmed ? "PermissionPromptConfirmed" : "PermissionPromptCleared", ...(confirmed && !verified ? { subtype: "unverified" } : {}) });
    },
    eventBus,
    // S19 — the Claude self-report rung (pid.json), consulted per sweep for seats whose
    // declared inventory staffs it; unreadable = null = the ladder falls, never errors.
    selfReportReader: (sessionName, seatNodeId) => {
      // The seat's own Claude config dir when it declares one, where its Claude writes pid.json.
      const sessionsDir = nodePath.join(claudeConfigRootFor(db, seatNodeId), "sessions");
      // The verified native process's own pid.json is the seat's after a /rename; the name match stays the fallback.
      const verdict = selfReportIdentities.getForNode(seatNodeId);
      const pid = verifiedSelfReportPid(verdict, sessionName);
      // The same verdict's start time binds that PID's file to the process (a reused PID's leftover file isn't it).
      const pidStartedAt = pid !== undefined ? verdict?.evidence.observedPidStartedAt ?? undefined : undefined;
      return readClaudeSelfReportEvidence({ sessionsDir, sessionName, seatNodeId, pid, ...(pidStartedAt ? { pidStartedAt } : {}) });
    },
    // pi and omp: after a restart, a runner seat takes its last recorded hook (current session and generation only).
    restoreHookEvidence: (seat, runtime) => restoredRunnerHookEvidence(agentActivityStore, seat, runtime),
    // After a restart, a seat's typed usage limit still in force holds again (Claude's hook, Codex's banner).
    restoreUsageLimitEvidence: (seat, runtime) => restoredUsageLimitEvidence(agentActivityStore, seat, runtime),
  });
  // 5b82324b — the STRUCTURAL activity cache (sibling of SeatActivityService). Captures pane TEXT once
  // per running seat per tick + classifies motion STRUCTURALLY, so the `rig ps` ACTIVITY column reflects
  // real liveness for hook-less / stale-hook / turn-boundary seats WITHOUT a per-request capture storm.
  // A confirmed prompt clearing recovers its refused queue wakes immediately, using the same
  // hook/pane resolution as status. No new captures, timer or delivery admission path.
  // The same reading lets a seat a full restore stopped at a prompt be reconciled once it resumes (#2622); set once
  // the attention reconciler exists, so a reading before then waits for the next change.
  let restoredSeatActivity: ((sessionName: string, state: string | undefined) => void) | undefined;
  let rexSeatActivity: ((sessionName: string, current: import("./domain/terminal/rex-agent-status.js").SeatActivity) => void) | undefined;
  const currentSeatActivity = (sessionName: string) => readCurrentSeatActivity({ hooks: agentActivityStore,
    structural: seatStructuralActivityService, runtimeOf: (s) => sessionRegistry.findResumeContextByName(s)?.runtime ?? null }, sessionName);
  // Set once the app's deps exist (below); an activity reading before then has no kept messages to send.
  let standbySends: StandbySends | undefined;
  const retryPromptWakes = (sessionName: string) => {
    const { activity, runtime, structural } = currentSeatActivity(sessionName);
    const state = activity?.state;
    void queueRepoInstance.retryPromptWakesOnClear(sessionName, state, structural?.state === "attention")
      .catch(error => console.warn(`Prompt-clear wake recovery: ${error instanceof Error ? error.name : typeof error}`));
    // A seat seen running or idle is reachable: re-send wakes recorded unroutable before it was bound (#2789).
    void queueRepoInstance.retryUnroutableWakesOnReachable(sessionName, state)
      .catch(error => console.warn(`Reachable-seat wake recovery: ${error instanceof Error ? error.name : typeof error}`));
    // An idle seat may have cleared the draft its draft-aware guard held a wake for (#48).
    void queueRepoInstance.retryDraftHeldWakesOnIdle(sessionName, state)
      .catch(error => console.warn(`Draft-held wake retry: ${error instanceof Error ? error.name : typeof error}`));
    // A plain message held only for that draft goes then too, in order, each through the same guarded delivery.
    void queueRepoInstance.deliverDraftHeldMessagesOnIdle(sessionName, state)
      .catch(error => console.warn(`Draft-held message delivery: ${error instanceof Error ? error.name : typeof error}`));
    // A message kept while the seat slept goes once it's awake (running or idle), behind queue work owed from before it.
    if (state === "idle" || state === "running") void standbySends?.deliverHeld(sessionName)
      .catch(error => console.warn(`Kept-message delivery: ${error instanceof Error ? error.name : typeof error}`));
    restoredSeatActivity?.(sessionName, state);
    rexSeatActivity?.(sessionName, { activity, runtime });
  };
  seatStructuralActivityService.attachActivityChanged(retryPromptWakes);
  // A held message whose last try met the person's recent typing, a drain or a restore is offered again from the same
  // per-tick sweep, even when the seat's state stays the same (#3991). No capture or delivery path of its own.
  // The same offer gives OpenRig's own paste the draft-aware guard left unsubmitted its bounded follow-up: the wake
  // ladder's retry cap of tries, its retry interval apart.
  attachDraftHeldReoffer(seatStructuralActivityService, queueRepoInstance, sessionName => currentSeatActivity(sessionName).activity?.state,
    { onError: error => console.warn(`Draft-held message re-offer: ${error instanceof Error ? error.name : typeof error}`),
      quietUntil: sessionName => deliveryGuard.inputQuietUntil(sessionName),
      withheldTries: resolveWakeRetryCap, withheldIntervalMs: () => resolveWakeRetryIntervalSeconds() * 1000 });
  eventBus.subscribe(event => { if (event.type === "agent.activity") retryPromptWakes(event.sessionName); });
  // #3315 — whether the daemon reaches its tmux server is state of its own (terminal-server-seats.ts): recorded once
  // per change, delivery to its seats held meanwhile, its return noticed by a read-only probe and owed work offered
  // again then. The daemon never restarts the server or a seat here.
  const terminalReachability = wireTerminalReachability({
    db, adapter: tmuxAdapter, drains: queueRepoInstance.deliveryDrains,
    socket: tmuxSelection?.socketPath ?? "the tmux default socket",
    emit: (change) => eventBus.emit(change),
    drainPendingWakeIntents: (opts) => queueRepoInstance.drainPendingWakeIntents(opts),
    retryPromptWakes,
  });
  // OPR.0.4.3.19 — SeatIdentityReconciler owns the liveness identity verdict
  // (the THIRD axis). Reconciles each running seat's pane PID/command against
  // the registered binding and persists the verdict so node-inventory can gate
  // the running/active green derivations. Started post-bind in index.ts.
  const seatIdentityReconciler = new SeatIdentityReconciler({
    db,
    tmux: tmuxAdapter,
    readPiRunnerState: (sessionName, runtime = "pi") => (runtime === "omp" ? ompAdapter : piAdapter).readRunnerSidecar(sessionName).state,
  });
  // cmuxFactory takes precedence (for tests), then cmuxExec-based CLI transport, then default
  const cmuxFactory = opts?.cmuxFactory
    ?? createCmuxCliTransport(opts?.cmuxExec ?? execCommand);
  const cmuxAdapter = new CmuxAdapter(
    cmuxFactory,
    { timeoutMs: opts?.cmuxTimeoutMs ?? 5000 }
  );

  // Read transcript config from env (passed by CLI via PNS-T02 config surface)
  const transcriptsEnabled = readOpenRigEnv("OPENRIG_TRANSCRIPTS_ENABLED", "RIGGED_TRANSCRIPTS_ENABLED") !== "false";
  const transcriptsPath = readOpenRigEnv("OPENRIG_TRANSCRIPTS_PATH", "RIGGED_TRANSCRIPTS_PATH") || undefined;
  const activityHookToken = readOpenRigEnv("OPENRIG_ACTIVITY_HOOK_TOKEN", "RIGGED_ACTIVITY_HOOK_TOKEN") || undefined;
  const activityHookUrl = readOpenRigEnv("OPENRIG_URL", "RIGGED_URL") || undefined;
  const openRigPort = readOpenRigEnv("OPENRIG_PORT", "RIGGED_PORT") || undefined;
  const openRigHost = readOpenRigEnv("OPENRIG_HOST", "RIGGED_HOST") || undefined;
  // OPR.0.4.3.28 B2 — self-provision a STABLE activity url+token so launched
  // seats reach the ingest endpoint without operator shell seeding (the
  // confirmed live break). The token persists across daemon restarts (matches
  // already-launched seats' frozen env); the URL derives from the daemon's
  // loopback + port (DEFAULT_PORT 7433 fallback). The SAME token becomes both
  // the ingest expected-token (server dep below) and the seats' env value, so
  // hook POSTs authenticate. Also snapshotted to activity-endpoint.json for the
  // relay file-discovery fallback used by reconcile/restored seats (B3).
  const resolvedActivityHookToken = activityHookToken ?? ensureActivityHookToken(OPENRIG_HOME);
  // Derive from the daemon's OWN bound host+port (honors an explicit OPENRIG_HOST
  // single-host bind; wildcard/absent → loopback) so seats post to a reachable
  // address — a hardcoded 127.0.0.1 breaks an explicit tailnet/hostname bind.
  const resolvedActivityHookUrl = activityHookUrl ?? deriveActivityUrl(openRigHost, openRigPort);
  // Beside them, the command that runs this daemon's own `rig`: an app whose PATH has no `rig`, such as Claude Desktop's
  // Code tab with OpenRig in a folder only a terminal's profile adds, runs it through the openrig plugin.
  const { pairedRigCommand } = await import("./domain/seat-launch-environment.js");
  writeActivityEndpointFile(OPENRIG_HOME, { baseUrl: resolvedActivityHookUrl, token: resolvedActivityHookToken, rigCommand: pairedRigCommand() ?? undefined });
  const startupSettings = new ContextPackSettingsStore().resolveConfig();
  const providerAuthEnv = collectAllowlistedProviderAuthEnv(
    startupSettings.recoveryProviderAuthEnvAllowlistRaw,
    process.env,
  );
  // OMP's extra provider keys reach OMP seats only (fresh launch and handover
  // successors); every other runtime's seat env is unchanged.
  const ompProviderEnv = collectAllowlistedProviderAuthEnv(startupSettings.recoveryProviderAuthEnvAllowlistRaw, process.env, "omp");
  const runtimeSessionEnv: Record<string, Record<string, string | undefined>> = {
    omp: ompProviderEnv,
    "omp-tui": ompProviderEnv,
  };
  const transcriptStore = new TranscriptStore({
    enabled: transcriptsEnabled,
    transcriptsRoot: transcriptsPath,
  });

  // Shared launch identity/activity env — used by NodeLauncher at launch AND
  // by the seat-handover full-cycle composer when it creates a successor
  // session (OPR.0.4.3.04), so a handed-over successor self-identifies +
  // reports activity exactly like a launched seat.
  const terminalTokenEnv = process.env.OPENRIG_TERMINAL_BEARER_TOKEN?.trim();
  const terminalBearerToken = opts && Object.prototype.hasOwnProperty.call(opts, "terminalBearerToken")
    ? opts.terminalBearerToken ?? null : terminalTokenEnv || null;
  // When Core runs Studio, seats get its UI folder and config, so the Press's digests skill finds Studio's rules in a sandboxed seat.
  const { studioSeatEnvironment } = await import("./domain/studio-startup.js");
  const studioSeatEnv = await studioSeatEnvironment(
    opts?.webUiEnabled ?? new ContextPackSettingsStore().resolveOne("ui.enabled").value === true, OPENRIG_HOME);
  const launchSessionEnv: Record<string, string | undefined> = {
    ...(process.platform === "win32" ? Object.fromEntries(["SystemRoot", "WINDIR", "ComSpec", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"].map(key => [key, process.env[key]])) : {}),
    PATH: process.env.PATH,
    OPENRIG_HOME,
    OPENRIG_DB: seatDbPath,
    TMUX_TMPDIR: process.env.TMUX_TMPDIR,
    OPENRIG_PORT: openRigPort,
    OPENRIG_HOST: openRigHost,
    OPENRIG_URL: resolvedActivityHookUrl,
    OPENRIG_ACTIVITY_HOOK_TOKEN: resolvedActivityHookToken,
    ...(terminalBearerToken ? { OPENRIG_TERMINAL_BEARER_TOKEN: terminalBearerToken } : {}),
    ...(opts?.bearerToken ? { OPENRIG_AUTH_BEARER_TOKEN: opts.bearerToken } : {}),
    ...providerAuthEnv,
    HOME: daemonHome,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    // The SSH agent socket, so git over SSH works in a seat (#1159). The path isn't key material, but the socket lets
    // the seat's coding agent use the keys loaded in ssh-agent. An empty value is left out like an unset one, so a
    // socket only the seat's terminal has never takes its place.
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK || undefined,
    CODEX_HOME: codexHome,
    ...studioSeatEnv,
  };
  // OPR.0.4.6.02 S1 — ONE shared tmux option-defaults applier, injected into
  // BOTH NodeLauncher and (via AppDeps → the seat-handover route) the fresh
  // successor launcher, so every fresh seat gets the same mouse/status/
  // clipboard defaults and the server-scope defaults assert once per daemon
  // lifetime (shared memo). The status-bar read resolves `terminal.status_bar`
  // FRESH per launch (resolveOne re-reads the config file) so an operator flip
  // applies to the NEXT launch without a daemon restart; a resolution failure
  // falls back to off (bar hidden).
  const tmuxOptionSettings = new ContextPackSettingsStore();
  tmuxAdapter.launchEnvironment = () => ({
    inheritTmuxEnvironment: tmuxOptionSettings.resolveOne("terminal.inherit_tmux_environment").value === true,
    // Reuse the selected auth/endpoint channel, not every daemon credential.
    // Ordinary shell/config roots remain daemon-selected; seat overrides are merged by the adapter.
    env: { ...Object.fromEntries(["LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "CLAUDE_CONFIG_DIR"]
      .map(key => [key, process.env[key]])), ...launchSessionEnv },
    // #2030: on Linux, the daemon's runtime directory, with a session bus address that can't connect.
    runtimeDir: seatRuntimeDir(process.env),
  });
  // #3253: a seat's own process limits (rig spec `process_limits`), read from its node at each launch.
  tmuxAdapter.seatProcessLimits = (nodeId) => rigRepo.getNodeProcessLimits(nodeId);
  // #80: the rig whose slice a seat's new scopes go beneath (rig spec `seat_slice: rig`), read at each launch.
  tmuxAdapter.seatSliceRig = (nodeId) => rigRepo.getNodeSeatSliceRig(nodeId);
  tmuxAdapter.builtinKernelSeatSliceRig = (nodeId) => rigRepo.getNodeBuiltinKernelSeatSliceRig(nodeId);
  const tmuxOptionDefaults = new TmuxOptionDefaultsApplier({
    tmuxAdapter,
    platform: opts?.tmuxOptionPlatform,
    readTmuxOptionDefaults: () => {
      try {
        return { statusBar: tmuxOptionSettings.resolveOne("terminal.status_bar").value === true };
      } catch {
        return { statusBar: false };
      }
    },
  });
  const { SeatLaunchEnvironment, launchExecutable } = await import("./domain/seat-launch-environment.js");
  const { createCodexVersionDetector } = await import("./domain/codex-version.js");
  const seatLaunchEnvironment = new SeatLaunchEnvironment(tmuxAdapter, launchSessionEnv, process.cwd(), undefined, configuredCodexHome,
    process.platform === "win32" ? "win32" : "posix",
    (nodeId, runtime, ignoreAccountHome) => runtime === "pi"
      ? effectiveRuntimeHome(db, nodeId, "pi", undefined, ignoreAccountHome)
      : ignoreAccountHome
      ? effectiveRuntimeHome(db, nodeId, runtime as HomeRuntime, runtime === "codex" ? configuredCodexHome : configuredClaudeHome, true)
      : seatAccountHome(db, nodeId, runtime));
  const detectCodexVersion = createCodexVersionDetector({ seatLaunchEnvironment, launchPath: process.env.PATH, codexHome: configuredCodexHome });
  const nodeLauncher = new NodeLauncher({
    onSeatRenameConfigMove: (move, from, to) => applySeatRenameConfigMove(move, from, to, entry => deps.gatewaySubsystem?.applySeatRenameMove(entry),
      (from, resolved) => deps.missionControlReadLayer?.applySeatRenameMove(from, resolved)),
    onSeatRenameBeforeMove: from => deps.compactionEnforcer?.invalidateOccupant(from),
    onSeatRenameComplete: (from, to) => {
      if (!deps.occupantInvalidator) throw new Error("Seat rename recovery needs the native occupant invalidator");
      deps.occupantInvalidator.invalidateRetiringOccupant({ retiringSessionName: from, successorSessionName: to });
    },
    db,
    rigRepo,
    sessionRegistry,
    eventBus,
    tmuxAdapter,
    transcriptStore,
    sessionEnv: launchSessionEnv,
    runtimeSessionEnv,
    tmuxOptionDefaults,
    createFolder: (dir: string) => { fs.mkdirSync(dir, { recursive: true }); },
    hostHold: () => hostHold.current(),
  });

  rigRepo.recoverSeatRename = nodeId => nodeLauncher.finishPendingSeatRename(nodeId);
  const snapshotRepo = new SnapshotRepository(db);
  const checkpointStore = new CheckpointStore(db);
  const snapshotCapture = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore });
  const claudeManagedLaunch = new ClaudeManagedLaunch(db, { ...launchSessionEnv, CLAUDE_CONFIG_DIR: configuredClaudeHome }, {
    OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN: process.env.OPENRIG_CLAUDE_DISABLE_ALTERNATE_SCREEN,
    // A survey choice OpenRig itself was started with is the value its Claude launches give a seat that names none.
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: process.env.CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY,
  }, (session, key) => tmuxAdapter.getSessionEnv(session, key));
  claudeManagedLaunch.onTokenNotApplied = (event) => { eventBus.emit(event); };
  // A managed Claude launch builds its own environment; this gives it the seat rig link every other seat launch puts first.
  claudeManagedLaunch.seatRigBin = () => seatLaunchEnvironment.seatRigBin();
  // The executable a seat's next launch reuses (claude-code-adapter's seatStartPath): capability checks ask that one too.
  claudeManagedLaunch.seatStartExecutable = (nodeId) => {
    const start = seatStartExecutable(sessionRegistry.latestClaudeLaunch(nodeId));
    return start ? { executable: start.executable, ...(start.script ? { script: start.script } : {}) } : undefined;
  };
  const claudeCollectorAssetPath = nodePath.resolve(import.meta.dirname, "../assets/claude-statusline-context.cjs");
  const claudeHooksManifestPath = nodePath.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/claude.json");
  const relay = claudeActivityRelayPath(OPENRIG_HOME);
  const readHookAssets = { exists: fs.existsSync, readFile: (file: string) => fs.readFileSync(file, "utf8") };
  const claudeLaunchTelemetry: ClaudeLaunchTelemetry = async (input) => {
    const denyInsteadOfPrompting = readClaudeDenyInsteadOfPromptingForLaunch(db, input.nodeId, input.warnings);
    if (input.args.includes("--bare") || input.args.includes("--safe-mode")) {
      if (denyInsteadOfPrompting !== undefined) input.warnings.push("Claude launch settings are disabled; the saved denyInsteadOfPrompting choice was not passed.");
      input.onStatusLineDecision?.({ decision: "unknown", reason: "settings_disabled", collectorAdded: false });
      return withoutClaudeLaunchTelemetry(input.args, { openrigHome: OPENRIG_HOME, session: input.session }, input.cwd, input.warnings, input.denied, input.onSeatFolderAdded);
    }
    const getPaneEnv = (name: string) => tmuxAdapter.getSessionEnv(input.paneSession, name).catch(() => undefined);
    const configDir = input.configDir ?? await getPaneEnv("CLAUDE_CONFIG_DIR")
      ?? claudeManagedLaunch.configPaths(input.cwd, input.nodeId).configDir;
    const corePlugin = vendoredCorePluginDir();
    let activitySelected = input.activitySelected;
    if (activitySelected === undefined) {
      const row = db.prepare("SELECT projection_entries_json FROM node_startup_context WHERE node_id = ?")
        .get(input.nodeId) as { projection_entries_json: string } | undefined;
      try {
        const entries: unknown = JSON.parse(row?.projection_entries_json ?? "[]");
        if (!Array.isArray(entries)) throw new Error("Invalid projection entries");
        activitySelected = entries.some(entry => entry?.category === "runtime_resource"
          && entry.resourceType === CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE);
      } catch { input.warnings.push("OpenRig could not read the seat's saved Claude activity-hook selection."); }
    }
    let events = activitySelected === undefined ? undefined
      : activitySelected ? deriveRelayEvents(readHookAssets, claudeHooksManifestPath) : [];
    if (activitySelected && !events?.length) {
      input.warnings.push("OpenRig could not load the selected activity hooks and kept the existing hooks.");
      events = undefined;
    }
    // #3245: a launch with launch.claude_sideload off loads no openrig-core, so its relay events stay OpenRig's own.
    if (events?.length && corePlugin && input.claudeSideload !== false) {
      const pluginFlag = "--plugin-dir";
      const flagDirs = input.args.flatMap((arg, index) => arg.startsWith(`${pluginFlag}=`) ? [arg.slice(pluginFlag.length + 1)]
        : arg === pluginFlag && input.args[index + 1] !== undefined ? [input.args[index + 1]!] : []);
      const pluginOnArgv = includesPluginDir(flagDirs.map(dir => nodePath.resolve(input.cwd, dir)), corePlugin);
      const pluginDirs = await getPaneEnv(CLAUDE_PLUGIN_DIRS_ENV);
      const pluginOnEnv = includesPluginDir(pluginDirs?.split(nodePath.delimiter) ?? [], corePlugin);
      // The core plugin's CLI environment channel was added in Claude Code 2.1.280.
      const version = pluginOnEnv && !pluginOnArgv ? await hookBridge.claudeVersionFor(input.executable) : null;
      const [major = 0, minor = 0, patch = 0] = (version ?? "").split(".").map(Number);
      if (pluginOnArgv || major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 280)))) {
        const provided = deriveRelayEvents(readHookAssets, nodePath.join(corePlugin, "hooks", "claude.json"));
        if (fs.existsSync(nodePath.join(corePlugin, "hooks", "scripts", "activity-relay.cjs"))) {
          events = events.filter(({ event }) => !provided.some(hook => hook.event === event));
        }
      }
    }
    if (events?.length && !fs.existsSync(relay)) {
      input.warnings.push("OpenRig could not stage the selected activity relay and kept the existing hooks.");
      events = undefined;
    }
    const collector = claudeAdapter.stageContextCollector();
    if (!collector) input.warnings.push("OpenRig could not stage its Claude context collector in instance state.");
    return withClaudeLaunchTelemetry(input.args, { openrigHome: OPENRIG_HOME, session: input.session,
      cwd: input.cwd, configDir: nodePath.resolve(input.cwd, configDir), collector, relay, events, seatFolder: input.seatFolder,
      throttleSeconds: rigRepo.getNodeStatuslineThrottle(input.nodeId), denyInsteadOfPrompting,
      onStatusLineDecision: input.onStatusLineDecision, denied: input.denied, onSeatFolderAdded: input.onSeatFolderAdded,
      prepareLocalCleanup: collector && !input.keepProjectSettings
        ? () => claudeAdapter.prepareLegacyLaunchSettingsCleanup(input.cwd, input.nodeId, input.warnings, input.paneSession) : undefined,
    }, input.warnings);
  };
  // The compaction settings a managed restore reads, at each launch, so the launch grants those files too (#1940).
  const restoreReadPolicy = () => {
    try {
      const settings = new ContextPackSettingsStore();
      const policy = settings.resolveClaudeCompactionPolicy();
      // The work and topology trees whose chain files the restore reads, and the context library its world profile serves.
      const root = (key: "workspace.root" | "workspace.catalog_path" | "topology.root" | "context.root") => { const value = settings.resolveOne(key).value; return typeof value === "string" && value.trim() ? value : null; };
      // The catalog names the project whose mission files the seat reads (managed-restore-read-access.ts projectMissionReads).
      return { extraInstructionFile: policy.messageFilePath || null, preparationRoot: policy.preparationRoot || null,
        workspaceRoot: root("workspace.root"), catalogPath: root("workspace.catalog_path"), topologyRoot: root("topology.root"), contextRoot: root("context.root") };
    } catch { return null; }
  };
  const roleMcp = roleMcpReader(db);
  // Each Claude or Codex seat gets only its own topology folder; topology.root is read at each launch.
  const prepareSeatFolder = (sessionName: string, reportUnavailable = false) => prepareCodexSeatFolder(sessionName,
    String(new ContextPackSettingsStore().resolveOne("topology.root").value), reportUnavailable);
  // #3245: a Claude seat with launch.claude_sideload off reads its skills by path, so each launch allows those reads. They
  // are the Claude storage's: a switch's staged Claude successor launches while the seat's row still names its old runtime.
  const sideloadOffReads = (nodeId: string) => sideloadOffSkillReads(
    { id: nodeId, runtime: "claude-code" }, db, false, claudeSeatSkillPathsForNode(db, nodeId));
  const claudeResume = new ClaudeResumeAdapter(tmuxAdapter, { roleMcp, claudeManagedLaunch, seatLaunchEnvironment, openrigHome: OPENRIG_HOME, restoreReadPolicy, prepareSeatFolder,
    hookBridgeLaunch: (nodeId, executable) => hookBridge.launchWanted(nodeId, executable),
    remoteControlLaunch: (nodeId) => rigRepo.getNodeClaudeRemoteControl(nodeId),
    launchTelemetry: claudeLaunchTelemetry, sideloadOffReads });
  // #275: one reader for both Codex launch adapters, with the PATH, HOME and CODEX_HOME a seat session gets.
  const readCodexNetworkDefault = codexNetworkDefaultReader({ launchPath: process.env.PATH, home: daemonHome, codexHome });
  const prepareTeamWorkspace = (sessionName: string, createDirs = true, reportUnavailable = false) => prepareCodexTeamWorkspace(sessionName,
    new ContextPackSettingsStore().resolveConfig().workspaceRoot,
    process.env.OPENRIG_SHARED_DOCS_ROOT?.trim() || nodePath.join(daemonHome, ".openrig", "shared-docs"), daemonHome, createDirs, reportUnavailable);
  // launch.codex_login_shell, read at each Codex launch (absent or unreadable = off).
  const readCodexLoginShell = () => { try { return new ContextPackSettingsStore().resolveOne("launch.codex_login_shell").value === true; } catch { return false; } };
  // #3385: a restore's resume completes an openrig-core upgrade waiting in its home. The seat is its newest session of that
  // name, so its own (stopped) Codex isn't counted.
  const upgradeCorePluginForRestore = async (session: string, home?: string) => {
    try {
      const row = db.prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(session) as { node_id: string } | undefined;
      await codexAdapter.upgradeCorePluginForResume(row?.node_id, home);
    } catch (err) { console.error(`[openrig] runtime setup warning: ${(err as Error).message}`); }
  };
  const codexResume = new CodexResumeAdapter(tmuxAdapter, { roleMcp, ensureManagedConfig: async (home?: string) => { await codexAdapter.ensureManagedConfig(home); }, conversationPluginOff: (home, seat, preResolvedVersion) => codexAdapter.conversationPluginOff(home, seat, preResolvedVersion), approvalsReviewerArg: (home, seat, approval) => codexAdapter.approvalsReviewerArg(home, seat, approval), upgradeCorePlugin: upgradeCorePluginForRestore, prepareTeamWorkspace, prepareSeatFolder, resolveGitAddDirs: resolveCodexGitAddDirs, seatLaunchEnvironment, codexHome: configuredCodexHome, launchPath: process.env.PATH, detectDaemonSupport: codexDaemonSupportProbe(process.env.PATH, undefined, configuredCodexHome), readNetworkDefault: readCodexNetworkDefault, codexLoginShell: readCodexLoginShell, codexVersion: (seat) => detectCodexVersion(seat ?? {}) });
  // OPR.0.4.6.PI1 — the Pi seat-state root + the compiled runner entry (daemon
  // dist). Shared by the Pi runtime adapter, the resume adapter, and the
  // resume-token capture sidecar reader.
  const piStateRoot = nodePath.join(OPENRIG_HOME, "state", "pi");
  const piStateRootForSession = (session: string) => piAccountStateRoot(db, piStateRoot, session);
  const ompStateRoot = nodePath.join(OPENRIG_HOME, "state", "omp");
  const ompStateRootForSession = (session: string) => piAccountStateRoot(db, ompStateRoot, session, "omp");
  const piRunnerEntryPath = nodePath.resolve(import.meta.dirname, "./adapters/pi-runner.js");
  // OPR.0.7.0.2: Pi seats report cost facts from persisted entries only while usage.pi_cost_facts is on;
  // read at each launch and resume, so the switch takes effect at the next one.
  const piUsageFactsEnabled = (): boolean => {
    try { return new ContextPackSettingsStore().resolveOne("usage.pi_cost_facts").value === true; } catch { return false; }
  };
  // OPR.0.7.0.2 K4: Pi seats look up OpenRouter's actual charge only while usage.pi_openrouter_charge is on (and
  // only alongside usage.pi_cost_facts); read at each launch and resume.
  const piOpenRouterChargeEnabled = (): boolean => {
    try { return new ContextPackSettingsStore().resolveOne("usage.pi_openrouter_charge").value === true; } catch { return false; }
  };
  const runnerGrants = runnerGrantIssuer(db, tmuxAdapter);
  const resumeRunnerGrant = (runtime: "pi" | "omp") => async (session: string, runId: string, cwd: string) => {
    const owners = db.prepare(`SELECT b.node_id AS nodeId FROM bindings b JOIN nodes n ON n.id=b.node_id
      JOIN sessions s ON s.node_id=n.id AND s.id=(SELECT id FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1)
      WHERE b.tmux_session=? AND s.session_name=? AND n.runtime=? AND s.status NOT IN ('superseded','detached','exited')`)
      .all(session, session, runtime) as Array<{ nodeId: string }>;
    const binding = owners.length === 1 ? sessionRegistry.getBindingForNode(owners[0]!.nodeId) : null;
    if (!binding) throw new Error(`The restored ${runtime} run has no unambiguous Core binding.`);
    return runnerGrants({ ...binding, cwd }, runtime, runId, 0);
  };
  const piResume = new PiResumeAdapter(
    tmuxAdapter,
    { readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"), exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }) },
    { stateRoot: piStateRoot, runnerEntryPath: piRunnerEntryPath },
    { runnerGrant: resumeRunnerGrant("pi"), accountHomeForSession: session => seatRuntimeHomeBySession(db, session, "pi"), stateRootForSession: piStateRootForSession, seatLaunchEnvironment, usageFactsEnabled: piUsageFactsEnabled, openRouterChargeEnabled: piOpenRouterChargeEnabled, launchPath: process.env.PATH },
  );
  // OMP runs its own terminal UI natively in the seat's pane. One launcher starts it for the runtime adapter (fresh,
  // resume, fork) and for legacy restore's resume adapter, with the seat extension the daemon ships loaded into it.
  const ompFsOps = {
    readBytes: (p: string) => fs.readFileSync(p),
    folderPresent,
    copyFile: (source: string, destination: string) => fs.copyFileSync(source, destination),
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"),
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    listFiles: (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory()).map((entry) => nodePath.relative(dir, nodePath.join(entry.parentPath, entry.name))),
    statMode: (p: string) => fs.statSync(p).mode,
    chmod: (p: string, m: number) => fs.chmodSync(p, m),
    linkInfo: lstatLinkInfo,
  };
  const ompSeatLauncher = new OmpSeatLauncher({
    seatLocation: session => ompSeatLocation(db, session),
    seatSkillsRootForSession: sessionName => {
      const row = db.prepare(`SELECT n.id FROM sessions s JOIN nodes n ON n.id = s.node_id
        WHERE s.session_name = ? AND n.runtime = 'omp-tui' ORDER BY s.id DESC LIMIT 1`).get(sessionName) as { id: string } | undefined;
      return row ? seatSkillPathsForNode(db, row.id)?.skillsRoot : undefined;
    },
    seatEnvKeys: (nodeId, sessionName) => {
      const resolvedNodeId = nodeId ?? (db.prepare(`SELECT n.id FROM sessions s JOIN nodes n ON n.id = s.node_id
        WHERE s.session_name = ? AND n.runtime = 'omp-tui' ORDER BY s.id DESC LIMIT 1`).get(sessionName) as { id: string } | undefined)?.id;
      return resolvedNodeId ? Object.keys(rigRepo.getEffectiveSeatEnv(resolvedNodeId)) : [];
    },
    tmux: tmuxAdapter,
    fsOps: ompFsOps,
    stateRoot: nodePath.join(OPENRIG_HOME, "state", "omp-tui"),
    seatExtensionPath: nodePath.resolve(import.meta.dirname, "../assets/omp/openrig-seat.js"),
    seatLaunchEnvironment,
    // The same `omp` preflight probes, pinned so a pane whose PATH differs still starts it. Absent: the pane's PATH.
    resolveOmpExecutable: () => launchSessionEnv.PATH ? launchExecutable("omp", launchSessionEnv.PATH, process.cwd()) : undefined,
    contextSidecarPath: (sessionName) => telemetrySidecarPath(contextUsageDirectory(OPENRIG_HOME), sessionName),
    nodeExecutable: durableNodeExecutable(),
  });
  const ompResume = new OmpResumeAdapter(
    tmuxAdapter,
    { readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"), exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }) },
    { stateRoot: ompStateRoot, runnerEntryPath: piRunnerEntryPath },
    { runnerGrant: resumeRunnerGrant("omp"), stateRootForSession: ompStateRootForSession, launchPath: process.env.PATH },
  );
  const ompTuiResume = new OmpTuiResumeAdapter(ompSeatLauncher, (p: string) => fs.existsSync(p));
  // Services infrastructure (RigEnv) — created early so restore/bootstrap can use it
  const { ComposeServicesAdapter } = await import("./adapters/compose-services-adapter.js");
  const { ServiceOrchestrator } = await import("./domain/service-orchestrator.js");
  const composeAdapter = new ComposeServicesAdapter(opts?.tmuxExec ?? execShellCommand);
  const serviceOrchestrator = new ServiceOrchestrator({ rigRepo, composeAdapter });

  // Filled after the pod-aware instantiator is constructed below. Keeping this
  // callback late-bound avoids making restore depend on construction order while
  // still giving fresh restores the same full launch path as `rig up`.
  let persistedFreshPodLaunch: RestoreOrchestratorDeps["freshLaunch"];
  let persistedFreshPodLaunchAvailable: ((rigId: string, nodeId: string) => boolean) | undefined;
  let persistedSeatSkillSelection: RestoreOrchestratorDeps["seatSkillSelection"];
  let persistedClaudeFragmentSelection: RestoreOrchestratorDeps["resolveClaudeFragments"];
  let persistedArmSeatContinuity: RestoreOrchestratorDeps["armContinuity"];
  let waitForPoolAfterDown: RestoreOrchestratorDeps["awaitSeatPoolSettlements"];
  const resolveClaudeFragments: NonNullable<RestoreOrchestratorDeps["resolveClaudeFragments"]> = async (rigId, nodeId) =>
    persistedClaudeFragmentSelection
      ? persistedClaudeFragmentSelection(rigId, nodeId)
      : { ok: false, reason: "the pod instantiator is not ready" };

  const restoreOrchestrator = new RestoreOrchestrator({
    awaitSeatPoolSettlements: async rigId => { await waitForPoolAfterDown?.(rigId); },
    db, rigRepo, sessionRegistry, eventBus, snapshotRepo, snapshotCapture,
    checkpointStore, nodeLauncher, tmuxAdapter, claudeResume, codexResume, piResume, ompResume, ompTuiResume,
    transcriptStore, serviceOrchestrator,
    getDesiredClaudeActivityHooks: createDesiredClaudeActivityHooksReader(db, {
      exists: (p: string) => fs.existsSync(p), readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    }),
    freshLaunch: async (rigId, nodeId, launchOpts) => persistedFreshPodLaunch
      ? persistedFreshPodLaunch(rigId, nodeId, launchOpts)
      : { status: "failed", error: "Pod instantiator is not ready for a fresh launch." },
    freshLaunchAvailable: (rigId, nodeId) => persistedFreshPodLaunchAvailable?.(rigId, nodeId) ?? false,
    seatSkillSelection: async (rigId, nodeId) => persistedSeatSkillSelection
      ? persistedSeatSkillSelection(rigId, nodeId)
      : { ok: false, reason: "the pod instantiator is not ready" },
    resolveClaudeFragments,
    armContinuity: async (rigId, nodeId) => persistedArmSeatContinuity ? persistedArmSeatContinuity(rigId, nodeId) : null,
    harnessNotStartedNotice: (input) => noticeHarnessNotStarted(db, queueRepoInstance, input),
    // A seat resumed with its own conversation is told once what OpenRig changed for it since it began (seat-freshness).
    seatFreshness: (input) => tellRestoredSeat({ create: (row) => queueRepoInstance.create(row),
      claudeLaunch: (nodeId, launchedSessionId) => sessionRegistry.latestClaudeLaunch(nodeId, launchedSessionId ? { excludeSessionId: launchedSessionId } : {}),
      records: managedBlockRecords(db) }, input),
  });

  // #2829 slice 1 — queue-driven seat cold start: the queue's positive no-receiver
  // evidence hands dormant opted-in seats of running rigs to the existing single-seat
  // launch door (launchSingleNode), which holds the delivery-guard lifecycle lease.
  // Late-wired here because the restore orchestrator is constructed after the queue;
  // the launcher itself is assigned once the runtime adapters map exists (a resume
  // needs the adapter to verify and relaunch the harness — without it the door fails
  // closed to awaiting-decision).
  let coldStartLaunch: import("./domain/seat-cold-start.js").SeatColdStartDeps["launchSingleNode"] | undefined;
  const seatColdStarter = new SeatColdStarter({
    deliveryGuard,
    db,
    currentGeneration: (nodeId) => sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    launchSingleNode: (rigId, logicalId, standby) => coldStartLaunch
      ? coldStartLaunch(rigId, logicalId, standby)
      : Promise.resolve({ ok: false, code: "launcher_not_ready", message: "cold-start launcher is not ready" }),
    probeSession: (sessionName) => tmuxAdapter.probeSession(sessionName),
    getNodeLaunchRecipe: (nodeId) => rigRepo.getNodeLaunchRecipe(nodeId),
  });
  queueRepoInstance.attachWakeWithoutReceiverNotifier((destination, pass) => seatColdStarter.notify(destination, pass));
  queueRepoInstance.attachStandbyWake((destination, owed) => seatColdStarter.wakeStandby(destination, owed));

  // The one wake decision (wake-decision.ts) and its two records: each wake attempt, and each seat's dated provider hold,
  // read into holds from the seat's own provider reports as they are recorded. Verdicts are recorded beside each wake
  // path's own checks for now; nothing they say changes a delivery yet.
  const wakeAttemptsStore = new WakeAttemptsStore(db, { deferWrites: true });
  const providerHoldsStore = new ProviderHoldsStore(db);
  // Reports are read into holds after the event's own turn and never wait for the database writer (deferWrites).
  const providerHoldReconciler = new ProviderHoldReconciler({ holds: providerHoldsStore, deferWrites: true,
    currentGeneration: (nodeId) => sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    continuedByAdoption: (nodeId, generation) => sessionRegistry.isOccupantContinuedByAdoption(nodeId, generation) });
  eventBus.subscribe(providerHoldReconciler.onEvent);
  const wakeGate = new WakeGate({
    reader: wakeDecisionReader({
      drainHolds: (sessionName, jobId) => queueRepoInstance.deliveryDrains.holds(sessionName, jobId),
      holds: providerHoldsStore,
      attempts: wakeAttemptsStore,
    }),
    attempts: wakeAttemptsStore,
    readSendResult: (result) => sendReceipt(result as SendResult),
    // The seat the send itself reaches, and its current occupant as the hold reconciler reads it.
    seatOf: wakeSeatResolver(db, (nodeId) => {
      try { return sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null; } catch { return null; }
    }),
  });
  queueRepoInstance.attachWakeGate(wakeGate);
  seatColdStarter.attachWakeGate(wakeGate);
  bridgeWakeGate = wakeGate;

  // Connect to cmux at startup — degrades gracefully if absent
  await cmuxAdapter.connect();

  // Reconcile all managed rigs — marks stale sessions as detached.
  // Capture aggregate counts and log a compact summary so cold-start truth
  // repair is visible in daemon output instead of silently swallowed.
  const endReconciliation = beginStartupPhase("reconciliation");
  const reconciler = new Reconciler({ db, sessionRegistry, eventBus, tmuxAdapter });
  const rigs = rigRepo.listRigs();
  let reconcileChecked = 0;
  let reconcileDetached = 0;
  let reconcileUnseen = 0;
  let reconcileErrors = 0;
  // Kernel boot restores a kernel only when this reconcile is what found it down.
  const detachedAtStart = new Set<string>();
  // This home's seats the reconcile found aren't on the daemon's tmux server, and another home's sessions under their
  // names: `rig status` says so (startupServerMismatchNote), and transcripts leave those namesakes out.
  const startupMismatch = { unseen: [] as ReconcileResult["unseen"], otherHome: [] as NonNullable<ReconcileResult["otherHome"]> };
  for (const rig of rigs) {
    try {
      const result = await reconciler.reconcile(rig.id, { home: OPENRIG_HOME });
      reconcileChecked += result.checked;
      startupMismatch.unseen.push(...result.unseen);
      startupMismatch.otherHome.push(...(result.otherHome ?? []));
      for (const other of result.otherHome ?? []) {
        try {
          // eslint-disable-next-line no-console
          console.warn(otherHomeSessionNotice(other, {
            stillRunsElsewhere: result.unseen.some((u) => u.sessionId === other.sessionId), nativeWindows: process.platform === "win32" }));
        } catch { /* logging must never throw */ }
      }
      reconcileDetached += result.detached;
      for (const id of result.detachedSessionIds) detachedAtStart.add(id);
      reconcileUnseen += result.unseen.length;
      reconcileErrors += result.errors.length;
      for (const u of result.unseen) {
        try {
          // eslint-disable-next-line no-console
          console.warn(`startup reconcile: ${u.sessionName} isn't on this daemon's tmux server, but its last observed process ${u.pid} is still running`
            + `${u.parent ? ` (parent process ${u.parent.pid}: ${u.parent.command.slice(0, 160)})` : ""}, so it was left as it was: not marked`
            + ` detached and not relaunched. The daemon is probably using a different tmux server from its seats (it didn't inherit their`
            + ` TMUX). Restart the daemon from inside the seats' tmux server, or with TMUX set to it; while any of this home's seats`
            + ` still run on this daemon's tmux server, a restart keeps it, so stop those seats first. A home on a tmux server of its`
            + ` own (terminal.tmux_server isolated) keeps it whatever TMUX says: run rig config set terminal.tmux_server inherit first.`
            + ` If OPENRIG_TMUX_SERVER sets isolation where the daemon starts, change it to inherit there instead.`);
        } catch { /* logging must never throw */ }
      }
      for (const e of result.errors) {
        try {
          // eslint-disable-next-line no-console
          console.warn(`startup reconcile warning: rig=${rig.id} session=${e.sessionId} error=${e.error}`);
        } catch { /* logging must never throw */ }
      }
    } catch (err) {
      reconcileErrors += 1;
      try {
        // eslint-disable-next-line no-console
        console.warn(`startup reconcile warning: rig=${rig.id} error=${err instanceof Error ? err.message : String(err)}`);
      } catch { /* logging must never throw */ }
    }
  }
  try {
    // eslint-disable-next-line no-console
    console.log(`startup reconcile: rigs=${rigs.length} checked=${reconcileChecked} detached=${reconcileDetached} unseen=${reconcileUnseen} errors=${reconcileErrors}`);
  } catch { /* logging must never throw */ }

  recordStartupPhase(slowOpRecorder, endReconciliation());

  // Transcript rotators are process-local. Reattach them after lifecycle
  // reconciliation so surviving tmux sessions keep ingesting across daemon
  // restarts while genuinely detached sessions stay excluded.
  wireTranscriptCaptureStops(db, eventBus);
  try {
    await resumeRunningTranscriptCaptures(db, tmuxAdapter, transcriptStore,
      new Set(startupMismatch.otherHome.map((other) => other.sessionName)));
  } catch (err) {
    try {
      // eslint-disable-next-line no-console
      console.warn(`startup transcript capture warning: ${err instanceof Error ? err.message : String(err)}`);
    } catch { /* logging must never throw */ }
  }

  const podRepo = new PodRepository(db);
  const rigSpecExporter = new RigSpecExporter({ rigRepo, sessionRegistry, podRepo });
  const rigSpecPreflight = new RigSpecPreflight({
    rigRepo, tmuxAdapter, exec: opts?.tmuxExec ?? execPreflightCommand, cmuxExec: opts?.cmuxExec ?? execCommand,
  });
  const rigInstantiator = new RigInstantiator({
    db, rigRepo, sessionRegistry, eventBus, nodeLauncher, preflight: rigSpecPreflight, tmuxAdapter,
  });

  // Phase 4: Package install services
  const packageRepo = new PackageRepository(db);
  const installRepo = new InstallRepository(db);
  const engineFsOps = {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, content: string) => fs.writeFileSync(p, content, "utf-8"),
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    copyFile: (src: string, dest: string) => fs.copyFileSync(src, dest),
    deleteFile: (p: string) => fs.unlinkSync(p),
  };
  const installEngine = new InstallEngine(installRepo, engineFsOps);
  const verifierFsOps = {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    exists: (p: string) => fs.existsSync(p),
  };
  const installVerifier = new InstallVerifier(installRepo, packageRepo, verifierFsOps);

  // Phase 5: Bootstrap services
  const bootstrapRepo = new BootstrapRepository(db);
  const exec = opts?.tmuxExec ?? execCommand;
  // Runtime --version/--help probes are bounded and end their process group: startup awaits the Codex probe
  // before it listens (fresh DB), so a hung binary must not hold it. An injected test exec keeps probing as given.
  const runtimeVerifier = new RuntimeVerifier({ exec, db, ...(opts?.tmuxExec ? {} : { probeExec: boundedProbeExec() }) });
  const probeRegistry = new RequirementsProbeRegistry(exec);
  if (process.platform === "win32" && !opts?.tmuxExec && !opts?.argvExec) {
    try {
      const detected = (await probeRegistry.probeCli("tmux")).detectedPath;
      if (detected && nodePath.win32.isAbsolute(detected)) setDaemonTmuxAttachCommand([detected]);
    } catch { /* unavailable discovery retains the normal executable lookup */ }
  }
  const externalInstallPlanner = new ExternalInstallPlanner();
  const externalInstallExecutor = new ExternalInstallExecutor({ exec, db });
  const packageInstallService = new PackageInstallService({ packageRepo, installRepo, installEngine, installVerifier });
  const resolverFsOps = {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    exists: (p: string) => fs.existsSync(p),
    listFiles: (dirPath: string) => {
      const results: string[] = [];
      /** Walk installation files and collect their relative paths. */
      function walk(dir: string, prefix: string) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) walk(nodePath.join(dir, entry.name), nodePath.join(prefix, entry.name));
          else results.push(prefix ? nodePath.join(prefix, entry.name) : entry.name);
        }
      }
      walk(dirPath, "");
      return results;
    },
  };
  const bundleSourceResolver = new BundleSourceResolver({ fsOps: resolverFsOps });
  // Pod-aware instantiator (AgentSpec reboot)
  const { PodRigInstantiator } = await import("./domain/rigspec-instantiator.js");
  const { reconcileSkillLoadout } = await import("./domain/skill-catalog.js");
  const { StartupOrchestrator } = await import("./domain/startup-orchestrator.js");
  const { ClaudeCodeAdapter, replaceClaudeFragment } = await import("./adapters/claude-code-adapter.js");
  // P20 — the projection manifest: record-at-apply so the projector can later
  // discriminate a stale re-projection (safe overwrite) from an operator edit (protect).
  const { ProjectionManifestStore } = await import("./domain/projection-manifest-store.js");
  const { hashContent } = await import("./domain/conflict-detector.js");
  const projectionManifestStore = new ProjectionManifestStore(db);
  // atom-4b — probe the manifest's readability AT BOOT. A rare per-lookup throw protects that one
  // target (conflict-detector: broken≠absent → operator_conflict); but a WHOLE-TABLE-unreadable
  // manifest degrades EVERY projection to protect — no overwrite ever applies — a safe but otherwise
  // SILENT systemic degrade. Warn loudly at boot so the operator knows projections are held pending a
  // DB repair, rather than silently discovering nothing projects.
  if (!projectionManifestStore.isReadable()) {
    console.warn(
      "projection-manifest UNREADABLE at boot — every projection will degrade to PROTECT (no overwrites apply) until the DB is repaired; investigate projection_manifest (migration 064).",
    );
  }
  const { CodexRuntimeAdapter, readRunningCodexHomes, defaultListProcessesOrThrow } = await import("./adapters/codex-runtime-adapter.js");
  const { PiRuntimeAdapter } = await import("./adapters/pi-runtime-adapter.js");
  const { OmpRuntimeAdapter } = await import("./adapters/omp-runtime-adapter.js");

  const startupOrchestrator = new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter,
    readFile: (p: string) => fs.readFileSync(p, "utf-8"), resolveClaudeFragments });
  startupOrchestrator.attachWakeGate(wakeGate);
  const runtimeSettings = new ContextPackSettingsStore().resolveConfig();
  // #2456: the adapters' guidance writes check and keep OpenRig's record of each managed block.
  const guidanceBlockRecords = managedBlockRecords(db);
  let codexActivityRelayPath: string | undefined;
  try {
    codexActivityRelayPath = stageCodexActivityRelay({ stateDir: OPENRIG_HOME });
  } catch (error) {
    console.warn("Could not stage the Codex activity relay; using the shipped relay:", error);
  }
  // Supply the full Claude seat inventory here, for provisioning during
  // launch/adoption as well as context polls. Like teardown, include saved and latest launched folders across rigs.
  const isSharedLegacyCollector: SharedLegacyCollectorCheck = (cwd, target, nodeId, projectLaunch) => {
    const stat = fs.statSync(target);
    if (stat.ino === 0) throw new Error("Legacy collector identity is unavailable");
    // Cleanup also checks the emptied .openrig directory; compare each target with its counterpart in the other cwd.
    const relativeTarget = nodePath.relative(cwd, target);
    // Earlier unthrottled managed launches read the project status line; their session records
    // don't say whether --settings overrode it. Exclude only the managed session in the launching
    // pane. A live claim or a different live managed session on the same node may still read the file.
    const rows = (projectLaunch ? db.prepare(`
      SELECT n.cwd, s.launched_cwd FROM sessions s JOIN nodes n ON n.id = s.node_id
      WHERE n.runtime = 'claude-code' AND s.status IN ('running', 'idle', 'unknown')
        AND (s.origin = 'claimed' OR n.id IS NOT ? OR s.session_name IS NOT ?)
    `).all(nodeId ?? null, projectLaunch.paneSession ?? null) : db.prepare(`
      SELECT n.cwd, s.launched_cwd FROM nodes n JOIN rigs r ON r.id = n.rig_id
      LEFT JOIN sessions s ON s.node_id = n.id
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
      WHERE n.runtime = 'claude-code' AND n.id IS NOT ? AND (r.archived_at IS NULL OR s.status = 'running')
    `).all(nodeId ?? null)) as Array<{ cwd: string | null; launched_cwd: string | null }>;
    return rows.some((row) => [row.cwd, row.launched_cwd].some((otherCwd) => {
      if (!otherCwd) return false;
      // Another process in the same folder may still use the legacy command from its launch settings.
      if (nodePath.resolve(otherCwd) === nodePath.resolve(cwd)) return true;
      try {
        const other = fs.statSync(nodePath.join(otherCwd, relativeTarget));
        if (other.ino === 0) throw new Error("Other Claude seat's collector identity is unavailable");
        return stat.dev === other.dev && stat.ino === other.ino;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error; // Cleanup is best-effort: an unknown identity must keep the file and directory.
      }
    }));
  };
  const claudeAdapter = new ClaudeCodeAdapter({ roleMcp, tmux: tmuxAdapter, seatLaunchEnvironment, claudeManagedLaunch, restoreReadPolicy, sideloadOffReads, prepareSeatFolder, hookBridgeLaunch: (nodeId: string, executable?: string, opts?: { preview?: boolean }) => hookBridge.launchWanted(nodeId, executable, opts), remoteControlLaunch: (nodeId: string) => rigRepo.getNodeClaudeRemoteControl(nodeId), launchTelemetry: claudeLaunchTelemetry, fsOps: { readBytes: (p: string) => fs.readFileSync(p), readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"), exists: (p: string) => fs.existsSync(p), folderPresent, replaceFragment: replaceClaudeFragment, mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }), copyFile: replaceFile, regularFileSize: (p: string) => { try { const s = fs.lstatSync(p); return s.isFile() ? s.size : null; } catch { return null; } }, listFiles: (dir: string) => { const r: string[] = []; /** Collect relative file paths recursively. */ function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name)); else r.push(pre ? nodePath.join(pre, e.name) : e.name); } } w(dir, ""); return r; }, readdir: (dir: string) => fs.readdirSync(dir), statMode: (p: string) => fs.statSync(p).mode, chmod: (p: string, m: number) => fs.chmodSync(p, m), homedir: os.homedir() }, stateDir: OPENRIG_HOME, seatStartPath: (nodeId: string) => sessionRegistry.latestClaudeLaunch(nodeId), collectorAssetPath: claudeCollectorAssetPath, autoDriveProviderPrompts: runtimeSettings.recoveryAutoDriveProviderPrompts, activityRelayPath: nodePath.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs"), claudeHooksManifestPath: nodePath.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/claude.json"), managedBlockRecords: guidanceBlockRecords, readProjectionHash: (targetPath) => projectionManifestStore.lastHash(targetPath), recordProjection: (targetPath: string, content: string) => projectionManifestStore.record({ targetPath, lastHash: hashContent(content), writtenAt: new Date().toISOString() }), isSharedLegacyCollector });
  const codexConfigChanges = new CodexConfigChanges();
  const codexAdapter = new CodexRuntimeAdapter({ roleMcp, configChanges: codexConfigChanges, managedBlockRecords: guidanceBlockRecords, prepareTeamWorkspace, prepareSeatFolder, tmux: tmuxAdapter, seatLaunchEnvironment, fsOps: { readBytes: (p: string) => fs.readFileSync(p), readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"), exists: (p: string) => fs.existsSync(p), folderPresent, mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }), copyFile: replaceFile, listFiles: (dir: string) => { const r: string[] = []; /** Collect relative file paths recursively. */ function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name)); else r.push(pre ? nodePath.join(pre, e.name) : e.name); } } w(dir, ""); return r; }, statMode: (p: string) => fs.statSync(p).mode, chmod: (p: string, m: number) => fs.chmodSync(p, m), homedir: daemonHome }, codexHome: configuredCodexHome, seatHome: (nodeId: string, ignoreAccountHome?: boolean) => seatRuntimeHome(db, nodeId, "codex", ignoreAccountHome).home, launchPath: process.env.PATH, detectDaemonSupport: codexDaemonSupportProbe(process.env.PATH, undefined, configuredCodexHome), readNetworkDefault: readCodexNetworkDefault, codexLoginShell: readCodexLoginShell, detectCodexVersion, activityRelayPath: codexActivityRelayPath ?? nodePath.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs"), resolveCorePluginDir: () => vendoredCorePluginDir(), resolveCoreLeaveOut: () => coreLeaveOutSkills(new ContextPackSettingsStore().resolveOne("skills.core_leave_out").value), resolveCorePluginSelected: (nodeId: string) => Boolean(seatCodexCorePluginDir({ id: nodeId, runtime: "codex" }, db)), listCodexSeats: () => db.prepare("SELECT n.id AS nodeId, b.tmux_session AS tmuxSession FROM nodes n LEFT JOIN bindings b ON b.node_id = n.id WHERE n.runtime = 'codex'").all() as Array<{ nodeId: string; tmuxSession: string | null }>,resolveHooksEnabled: async () => {
    const { SettingsStore } = await import("./domain/user-settings/settings-store.js");
    return new SettingsStore().resolveOne("runtime.codex.hooks_enabled").value as boolean;
  }, resolveManagedConfigSettings: async () => {
    const { SettingsStore } = await import("./domain/user-settings/settings-store.js");
    const enabled = new SettingsStore().resolveOne("runtime.codex.hooks_enabled").value as boolean;
    const row = db.prepare("SELECT version FROM runtime_verifications WHERE runtime = 'codex' ORDER BY verified_at DESC LIMIT 1").get() as { version: string | null } | undefined;
    if (row?.version) return { enabled, codexVersion: row.version };
    try {
      return { enabled, codexVersion: (await runtimeVerifier.verifyCodex()).version ?? undefined };
    } catch { return { enabled }; /* codex not available — skip feature flag */ }
  } });
  // Readiness and model readers share one bounded census, not one OS spawn per seat.
  const { ProcessCensus: ModelProcessCensus } = await import("./domain/process-census.js");
  // The running-home proof also consumes this census outside a poll. It needs the foreground process fields
  // (pgid/tpgid and executable/argv) the resume-metadata lister projects away, and fresh rechecks must stay strict.
  const modelCensus = new ModelProcessCensus({ list: opts => listNativeProcessesOrThrow(opts) });
  // OPR.0.4.6.PI1 — the RPC-first Pi adapter (runner-in-a-pane). Same fsOps
  // shape as the Codex adapter; seat isolation roots under piStateRoot.
  const piAdapter = new PiRuntimeAdapter({ runnerGrants, managedBlockRecords: guidanceBlockRecords, tmux: tmuxAdapter, seatLaunchEnvironment, fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"), exists: (p: string) => fs.existsSync(p), folderPresent, mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }), listFiles: (dir: string) => { const r: string[] = []; /** Collect relative file paths recursively. */ function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name)); else r.push(pre ? nodePath.join(pre, e.name) : e.name); } } w(dir, ""); return r; }, statMode: (p: string) => fs.statSync(p).mode, chmod: (p: string, m: number) => fs.chmodSync(p, m), linkInfo: lstatLinkInfo }, stateRootForSession: piStateRootForSession, stateRoot: piStateRoot, runnerEntryPath: piRunnerEntryPath, launchPath: process.env.PATH, usageFactsEnabled: piUsageFactsEnabled, openRouterChargeEnabled: piOpenRouterChargeEnabled });
  const ompAdapter = new OmpRuntimeAdapter({ runnerGrants, managedBlockRecords: guidanceBlockRecords, tmux: tmuxAdapter, fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"), exists: (p: string) => fs.existsSync(p), folderPresent, mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }), listFiles: (dir: string) => { const r: string[] = []; /** Collect relative file paths recursively. */ function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name)); else r.push(pre ? nodePath.join(pre, e.name) : e.name); } } w(dir, ""); return r; } }, stateRoot: ompStateRoot, stateRootForSession: ompStateRootForSession, runnerEntryPath: piRunnerEntryPath, launchPath: process.env.PATH });
  const ompTuiAdapter = new OmpTuiRuntimeAdapter({ managedBlockRecords: guidanceBlockRecords, tmux: tmuxAdapter, fsOps: ompFsOps, launcher: ompSeatLauncher,
    boundPaneForSession: session => {
      const address = sessionRegistry.resolveAddress(session);
      if (address?.sessionName !== session) return null;
      const binding = sessionRegistry.getBindingForNode(address.nodeId);
      return binding?.attachmentType === "tmux" && binding.tmuxSession === session ? binding.tmuxPane : null;
    },
  });
  // OPR.0.5.1.1 — the stub runtime adapter (Pi-shaped node-script runner in a pane).
  // Same fsOps shape as Pi; the compiled runner entry lives in the daemon dist.
  const { StubRuntimeAdapter } = await import("./adapters/stub-runtime-adapter.js");
  const stubRunnerEntryPath = nodePath.resolve(import.meta.dirname, "./adapters/stub-runner.js");
  const stubAdapter = new StubRuntimeAdapter({ managedBlockRecords: guidanceBlockRecords, tmux: tmuxAdapter, fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf-8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"), exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }), listFiles: (dir: string) => { const r: string[] = []; /** Collect relative file paths recursively. */ function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name)); else r.push(pre ? nodePath.join(pre, e.name) : e.name); } } w(dir, ""); return r; } }, runnerEntryPath: stubRunnerEntryPath });

  // plugin-primitive Phase 3a slice 3.5 — ensure Codex feature flag
  // codex_hooks = true is set in ~/.codex/config.toml so plugin-shipped
  // hooks fire on Codex runtime. Slice 27 also creates the default
  // user-owned Claude compaction extra-instructions placeholder.
  // Operator can disable Codex hooks via OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED
  // or rig config set runtime.codex.hooks_enabled false.
  try {
    const { ensureDefaultClaudeCompactionFiles } = await import("./domain/user-settings/settings-store.js");
    ensureDefaultClaudeCompactionFiles(OPENRIG_HOME);
    // The Codex config is the user's file: write it at boot only when this daemon already
    // has a Codex seat; otherwise the first Codex launch ensures it (CodexRuntimeAdapter.prepareLaunch).
    // A disabled hooks setting still strips a stale managed block at every boot.
    if (db.prepare("SELECT 1 FROM nodes WHERE runtime = 'codex' LIMIT 1").get()) {
      await codexAdapter.ensureManagedConfig();
    } else {
      await codexAdapter.stripManagedHooksIfDisabled();
    }
  } catch (err) {
    console.error(`[openrig] runtime setup warning: ${(err as Error).message}`);
  }

  const endManagedPlugins = beginStartupPhase("managed_plugins");
  // plugin-primitive Phase 3a slice 3.2 — vendor the bundled openrig-core plugin into
  // ~/.openrig/plugins/openrig-core/ (local only: the bundled copy is the source of truth).
  try {
    const { PluginVendorService, nodePluginVendorFs } = await import("./domain/plugin-vendor-service.js");
    const vendoredAssetsDir = nodePath.resolve(import.meta.dirname, "../assets/plugins");
    const userPluginsDir = getDefaultOpenRigPath("plugins");
    const vendorService = new PluginVendorService({
      vendoredAssetsDir,
      userPluginsDir,
      fs: nodePluginVendorFs(),
      logger: (...args) => console.log("[openrig]", ...args),
    });
    // skills.core_leave_out: the skills this machine keeps out of its copy (a digests skill it maintains itself, say), every start.
    const leaveOut = coreLeaveOutSkills(new ContextPackSettingsStore().resolveOne("skills.core_leave_out").value);
    await vendorService.ensureVendored("openrig-core", leaveOut);
    // Global skills go under the account home skill discovery scans (profile-resolver.ts), even when HOME is empty.
    for (const skill of ["openrig-skills", "refocusing"]) {
      try {
        vendorService.ensureSkillGlobally("openrig-core", skill, [
          nodePath.join(daemonHome, ".claude", "skills"),
          nodePath.join(daemonHome, ".agents", "skills"),
        ]);
      } catch (err) {
        console.error(`[openrig] global ${skill} skill setup warning: ${(err as Error).message}`);
      }
    }
    // building-studio-apps: the pinned Studio SDK's skill, which build-package copies into the packaged plugin, so a person's own
    // agent asked for an app builds a Studio app (without it, such an agent built a plain web page instead). Absent from a source
    // checkout's plugin, or left out on this machine (skills.core_leave_out): then nothing is seeded and nothing is said. The
    // leave-out is read here too, so a copy that couldn't be moved aside still isn't published.
    if (!leaveOut.includes("building-studio-apps")
      && fs.existsSync(nodePath.join(userPluginsDir, "openrig-core", "skills", "building-studio-apps", "SKILL.md"))) {
      try {
        vendorService.ensureSkillGlobally("openrig-core", "building-studio-apps", [
          nodePath.join(daemonHome, ".claude", "skills"),
          nodePath.join(daemonHome, ".agents", "skills"),
        ]);
      } catch (err) {
        console.error(`[openrig] global building-studio-apps skill setup warning: ${(err as Error).message}`);
      }
    }
    // `rigs` is the person-facing guide (skills/rigs, the skills.sh front door), for a session that isn't on a
    // team yet, so it isn't a plugin skill: that would put it in every seat's loadout. Its packaged copy
    // installs under OpenRig's own version, so each upgrade refreshes it; a copy installed another way has no
    // OpenRig marker and is left as it is.
    try {
      const { getDaemonVersion } = await import("./domain/daemon-version.js");
      vendorService.ensureSkillDirGlobally(nodePath.resolve(import.meta.dirname, "../assets/skills/rigs"), "rigs", getDaemonVersion(), [
        nodePath.join(daemonHome, ".claude", "skills"),
        nodePath.join(daemonHome, ".agents", "skills"),
      ]);
    } catch (err) {
      console.error(`[openrig] global rigs skill setup warning: ${(err as Error).message}`);
    }
  } catch (err) {
    console.error(`[openrig] plugin vendor setup warning: ${(err as Error).message}`);
  }

  // After vendoring, so Codex installs the openrig-core version this daemon ships: only when some Codex seat's resolved
  // selection includes it (a daemon whose Codex seats didn't select it never installs it). An upgrade waits while a Codex
  // seat runs in that home, and the warning names the seats (#3385).
  try {
    const codexNodes = db.prepare("SELECT id FROM nodes WHERE runtime = 'codex'").all() as Array<{ id: string }>;
    await codexAdapter.ensureCodexCorePluginAtBoot(codexNodes.some(({ id }) => Boolean(seatCodexCorePluginDir({ id, runtime: "codex" }, db))));
  } catch (err) {
    console.error(`[openrig] runtime setup warning: ${(err as Error).message}`);
  }

  // The seat rig links OpenRig made in this home lead to this daemon's CLI from here on, so a seat kept running across an
  // upgrade to an install in another folder runs it at its next rig call. A link someone changed is left as it is and named.
  try {
    const { pairedRigCliPath } = await import("./domain/seat-launch-environment.js");
    const cli = pairedRigCliPath();
    if (cli) {
      const { pointSeatRigLinks, seatRigLinkLines } = await import("./domain/seat-rig-links.js");
      for (const line of seatRigLinkLines(pointSeatRigLinks(nodePath.resolve(OPENRIG_HOME), cli))) console.log(`[openrig] seat rig links: ${line}`);
    }
  } catch (err) {
    console.error(`[openrig] seat rig links warning: ${(err as Error).message}`);
  }

  recordStartupPhase(slowOpRecorder, endManagedPlugins());

  // PL-014: one daemon-scoped ContextPackLibraryService backs the
  // delivery-free /api/context-packs list/sync/compose/read/delete/preview/pieces
  // routes. Startup context-pack expansion is intentionally unsupported;
  // dedicated send/broadcast/walk/queue verbs own delivery.
  const contextPackLibrary = (() => {
    // OPR.0.5.9.5 Wave B — config-resolved canonical context library. The
    // shared instance initializer normally creates both roots; the mkdirs keep
    // direct createDaemon test harnesses compatible.
    const userPacksRoot = new ContextPackSettingsStore().resolveOne("context.root").value as string;
    const [contextRoot, systemPacksRoot] = openRigContextLibraryRoots(userPacksRoot);
    try { fs.mkdirSync(systemPacksRoot, { recursive: true }); } catch { /* best-effort */ }
    const roots: Array<{ path: string; sourceType: "builtin" | "user_file" | "workspace" }> = [
      { path: contextRoot, sourceType: "user_file" },
      { path: systemPacksRoot, sourceType: "user_file" },
    ];
    try {
      const settingsStore = new ContextPackSettingsStore();
      const cfg = settingsStore.resolveConfig();
      const workspacePacksRoot = nodePath.join(cfg.workspaceRoot, ".openrig", "context-packs");
      // Registered even before it exists: scan() skips a missing root, so a
      // folder created after startup is found by the next sync, not a restart.
      if (workspacePacksRoot !== userPacksRoot && workspacePacksRoot !== systemPacksRoot) {
        roots.push({ path: workspacePacksRoot, sourceType: "workspace" });
      }
    } catch { /* settings unavailable; fall through with user-file root only */ }
    const builtinPacksRoot = runningShippedContextPacksRoot();
    if (fs.existsSync(builtinPacksRoot)) {
      roots.unshift({ path: builtinPacksRoot, sourceType: "builtin" });
    }
    const lib = new ContextPackLibraryService({ roots });
    lib.scan();
    return lib;
  })();

  // PL-016 Item 2 + Item 4: hoist AgentImageLibraryService construction
  // so the PodRigInstantiator can resolve `session_source: mode:
  // agent_image` at materialize time. Same instance returned to deps
  // below so /api/agent-images/* + the SnapshotCapturer share it.
  const agentImageRootBuilder = () => {
    const userImagesRoot = getDefaultOpenRigPath("agent-images");
    try { fs.mkdirSync(userImagesRoot, { recursive: true }); } catch { /* best-effort */ }
    const roots: Array<{ path: string; sourceType: "builtin" | "user_file" | "workspace" }> = [
      { path: userImagesRoot, sourceType: "user_file" },
    ];
    try {
      const settingsStore = new ContextPackSettingsStore();
      const cfg = settingsStore.resolveConfig();
      const workspaceImagesRoot = nodePath.join(cfg.workspaceRoot, ".openrig", "agent-images");
      if (workspaceImagesRoot !== userImagesRoot && fs.existsSync(workspaceImagesRoot)) {
        roots.push({ path: workspaceImagesRoot, sourceType: "workspace" });
      }
    } catch { /* settings unavailable */ }
    return { userImagesRoot, roots };
  };
  const agentImageLibrary = (() => {
    const { roots } = agentImageRootBuilder();
    const lib = new AgentImageLibraryService({ roots });
    lib.scan();
    return lib;
  })();
  const snapshotCapturer = new SnapshotCapturer({
    db,
    rigRepo,
    sessionRegistry,
    agentImageLibrary,
    targetRoot: getDefaultOpenRigPath("agent-images"),
  });

  const continuityPolicyMaterializer = new ContinuityPolicyMaterializer(
    watchdogJobsRepoInstance,
    ({ sessionId }) => {
      const row = db.prepare("SELECT resume_token, node_id FROM sessions WHERE id = ?").get(sessionId) as
        | { resume_token: string | null; node_id: string }
        | undefined;
      const token = row?.resume_token;
      if (!token) return null;
      // The seat's own Claude config dir when it declares one, where its transcripts are.
      const claudeRoot = claudeConfigRootFor(db, row?.node_id);
      return findClaudeTranscriptByToken(nodePath.join(claudeRoot, "projects"), token);
    },
  );

  const environmentDriver = new OpenShellDriver();
  const environmentPlatform = new EnvironmentPlatform(db, environmentDriver);
  // #3253: a seat placed in an environment guest can't get a host scope for its agent (the scope would hold only the
  // local viewer). The session name finds a placement its node has not claimed yet, before the seat's first launch.
  tmuxAdapter.seatInEnvironmentGuest = (nodeId, session) => environmentPlatform.forNode(nodeId, session) !== null;
  const checkGuestActivityEndpoint = (origin: string) => {
    const url = new URL(origin);
    if (!opts?.guestActivityPort || Number(url.port || (url.protocol === "https:" ? 443 : 80)) !== opts.guestActivityPort)
      throw new Error("The guest activity origin must name the configured guest-only listener; the host API is not a guest endpoint");
  };
  const environmentStartup = new EnvironmentStartup(environmentPlatform, nodePath.join(OPENRIG_HOME, "state", "environment-staging"), async input => {
    // The one shared P6 implementation owns token issuance and ingress validation.
    const { ActivityGrantStore, guestActivityEnv } = await import("./domain/activity-grants.js");
    checkGuestActivityEndpoint(input.guestBaseUrl);
    const grant = new ActivityGrantStore(db).issue({ nodeId: input.nodeId, generation: input.generation, issuedBy: input.seat });
    return { grantId: grant.grantId, env: guestActivityEnv(grant, input.seat, input.guestBaseUrl) };
  }, checkGuestActivityEndpoint);

  // #3395: the seat-pool arm the launch and the re-apply call, bound once the pool is composed below (with the session
  // transport); until then, and without it, nothing is armed.
  const lateSeatPoolArm: { fn?: (nodeId: string) => string | null } = {};
  // #4398: the rig's declared watchdogs, ensured at each target start and stopped by `rig down`.
  const declaredWatchdogs = new DeclaredWatchdogs({ db, rigRepo, jobsRepo: watchdogJobsRepoInstance });
  const podInstantiator = new PodRigInstantiator({
    declaredWatchdogs,
    db, rigRepo, podRepo,
    rosterReadyNotice: (rigId, sessions) => noticeRosterReady(queueRepoInstance, rigId, sessions),
    seatPoolArm: (nodeId) => lateSeatPoolArm.fn?.(nodeId) ?? null,
    sessionRegistry, eventBus, nodeLauncher, startupOrchestrator,
    fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) },
    adapters: withCommunityHarnesses({ "claude-code": claudeAdapter, "codex": codexAdapter, "pi": piAdapter, "omp": ompAdapter, "omp-tui": ompTuiAdapter, "stub": stubAdapter, "terminal": new (await import("./adapters/terminal-adapter.js")).TerminalAdapter() }, { tmux: tmuxAdapter, seatLaunchEnvironment, environmentStartup, piAdapter, runnerGrants,
      revokeUnoptedContextGrants: (nodeId, reason) => new ActivityGrantStore(db).revokeContextScopeForNode(nodeId, reason) }),
    tmuxAdapter,
    agentImageLibrary,
    continuityPolicyMaterializer,
    exec: opts?.tmuxExec ?? execPreflightCommand,
    // OPR.0.5.3.6 — shipped topology chain-file defaults install under the
    // typed topology.root at materialization (copy-if-absent).
    topologyRootResolver: () => String(new ContextPackSettingsStore().resolveOne("topology.root").value),
    onboardingEnabledResolver: () =>
      new ContextPackSettingsStore().resolveOne("onboarding.default_pack.enabled").value === true,
    skillsRootResolver: () =>
      String(new ContextPackSettingsStore().resolveOne("skills.root").value),
    systemWorldResolver: () => {
      const settings = new ContextPackSettingsStore();
      const cfg = settings.resolveConfig();
      const selected = settings.resolveOne("context.system_world");
      return resolveSystemWorld({
        contextRoot: cfg.contextRoot,
        selection: String(selected.value),
        source: selected.source,
      });
    },
    skillReconciler: reconcileSkillLoadout,
    // An installed Studio app's skills now (the app skills contract), for the app's owner on a launching seat.
    appSkills: (appId) => appSkillsOf(process.env.OPENRIG_STUDIO_DIR || getDefaultOpenRigPath("studio"), appId)?.entries ?? null,
  });
  persistedFreshPodLaunch = (rigId, nodeId, launchOpts) => podInstantiator.launchPersistedFresh(rigId, nodeId, launchOpts);
  persistedFreshPodLaunchAvailable = (rigId, nodeId) => podInstantiator.canLaunchPersistedFresh(rigId, nodeId);
  persistedSeatSkillSelection = (rigId, nodeId) => podInstantiator.seatSkillSelection(rigId, nodeId);
  persistedClaudeFragmentSelection = podInstantiator.seatClaudeFragments;
  // A start that is not the first (a restore, a fresh launch) arms the seat's continuity notice the way the first start does:
  // the strategy as the spec says today, reconciled by the seat's stable session name (one job, never a duplicate).
  persistedArmSeatContinuity = async (rigId, nodeId) => {
    const policy = await podInstantiator.seatContinuityPolicy(rigId, nodeId);
    if (!policy.ok) return policy.silent ? null : `continuity policy was not re-armed for node ${nodeId}: ${policy.reason}`;
    const live = sessionRegistry.getLatestLiveSessions(rigId).find((session) => session.nodeId === nodeId);
    if (!live) return null;
    continuityPolicyMaterializer.arm({ compactionStrategy: policy.compactionStrategy, mechanic: policy.mechanic, runtime: policy.runtime,
      targetSession: live.sessionName, sessionId: live.sessionId });
    return null;
  };
  // #4398: every start that arms continuity (restore, seat start) ensures the seat's declared watchdogs too; this is how
  // `rig up <name>` resumes the jobs `rig down` stopped. Declared jobs don't depend on the continuity policy, so a seat
  // with none still gets them.
  {
    const armContinuityOnly = persistedArmSeatContinuity;
    persistedArmSeatContinuity = async (rigId, nodeId) => {
      let continuity: string | null = null;
      try {
        continuity = await armContinuityOnly!(rigId, nodeId);
      } catch (err) {
        continuity = `continuity policy was not armed for node ${nodeId}: ${(err as Error).message}`;
      }
      const declared = sessionRegistry.getLatestLiveSessions(rigId).some((session) => session.nodeId === nodeId)
        ? declaredWatchdogs.armForNode(rigId, nodeId) : [];
      const problems = [...(continuity ? [continuity] : []), ...declared];
      return problems.length > 0 ? problems.join("; ") : null;
    };
  }

  const podBundleSourceResolver = new PodBundleSourceResolver();

  const bootstrapOrchestrator = new BootstrapOrchestrator({
    db, bootstrapRepo, runtimeVerifier, probeRegistry,
    installPlanner: externalInstallPlanner, installExecutor: externalInstallExecutor,
    packageInstallService, rigInstantiator, fsOps: resolverFsOps,
    bundleSourceResolver, podInstantiator, podBundleSourceResolver,
    serviceOrchestrator, rigRepo,
    // A bundle's packs land in context.root before its seats launch; rescan
    // so the live library serves them on the first turn.
    routeBundleContents: (bundlePath, opts) => routeBundleContents(bundlePath, {
      ...opts,
      onContextPacksRouted: () => contextPackLibrary.scan(),
    }),
  });

  // V0.3.1 slice 05 kernel-rig-as-default — auto-boot the kernel rig
  // on daemon-start. Forward-fix #3 architectural: the bootstrap is
  // FIRED in the background, not awaited. createDaemon completes as
  // soon as the tracker is created so server.ts can bind healthz
  // independent of kernel-agent readiness. A broken kernel agent no
  // longer keeps the daemon HTTP surface from starting.
  //
  // Tracker state is exposed via /api/kernel/status (route below) and
  // the CLI's `rig daemon start --wait-for-kernel` flag polls it.
  // After the configurable degraded-timer window (default 90s; env
  // override OPENRIG_KERNEL_DEGRADED_MS for ops + test fixtures), the
  // tracker emits a single `kernel.agent.degraded` event for
  // observability. The kernel rig is still the only rig the daemon
  // auto-boots; other rigs require explicit operator-initiated
  // `rig up` / `rig restore` per amended IMPL-PRD §16.2. Once the daemon
  // runs, a seat of any rig that declares keep_alive also comes back when
  // it falls (the keep-alive supervisor below, #2940); one stopped on
  // purpose stays down.
  const runtimeAdaptersMap = withCommunityHarnessResolver({
    "claude-code": claudeAdapter,
    "codex": codexAdapter,
    "pi": piAdapter,
    "omp": ompAdapter,
    "omp-tui": ompTuiAdapter,
    "stub": stubAdapter,
    "terminal": new (await import("./adapters/terminal-adapter.js")).TerminalAdapter(),
  }, { tmux: tmuxAdapter, seatLaunchEnvironment, environmentStartup, piAdapter, runnerGrants,
    // Same revocation as the fresh-launch adapters above: a relaunch (cold-start, kernel restore,
    // keep-alive) must drop a kept context credential just as surely when its preset no longer opts in.
    revokeUnoptedContextGrants: (nodeId, reason) => new ActivityGrantStore(db).revokeContextScopeForNode(nodeId, reason) });
  // #2829 slice 1 — the cold-start launcher, now that the runtime adapters exist:
  // a resume needs its adapter to verify continuity and relaunch the harness (the
  // door fails closed to awaiting-decision without one), as the HTTP launch routes do.
  coldStartLaunch = (rigId, logicalId, standby) => restoreOrchestrator.launchSingleNode(rigId, logicalId, {
    adapters: runtimeAdaptersMap,
    fsOps: { exists: (path: string) => fs.existsSync(path) },
    requireCurrentOccupant: true,
    ...(standby ? { standby } : {}),
  });
  // The kernel's Operator whose start fails or ends needing attention is told to its person once per episode, in Needs you.
  // Watched from before the kernel boots, so a first boot's failure is told too. Nothing here retries or changes the start.
  watchOperatorDown({ db, eventBus, queue: queueRepoInstance, onOutcome: (o) => {
    if (o.outcome === "raised") console.log(`operator-down: told ${o.to} in Needs you (${o.qitemId})`);
    else if (o.outcome === "no-person" || o.outcome === "failed") console.warn(`operator-down: not told (${o.outcome}): ${o.why}`);
  } });
  let kernelBootTracker: import("./domain/kernel-boot-tracker.js").KernelBootTracker | undefined;
  // What `rig status` shows under its Kernel line about the tmux server: the selection's note (a server this home isolated
  // itself onto, or one it kept while its seats still run there), then any seats this start found aren't on it.
  const tmuxServerNote = [tmuxSelection?.note, startupServerMismatchNote(startupMismatch, tmuxSelection?.socketPath)]
    .filter(Boolean).join(" ") || undefined;
  let retryKernelBoot: import("./domain/kernel-boot.js").KernelBootRetry | undefined;
  // Whether a kernel was here before this start: one left running or restored keeps its first-launch guidance.
  let kernelExisted = false;
  try { kernelExisted = rigRepo.findUnarchivedRigsByName("kernel").length > 0; } catch { /* read as new: the guidance is only recorded */ }
  try {
    const { bootKernelIfNeeded, kernelBootRetry } = await import("./domain/kernel-boot.js");
    const { KernelBootTracker } = await import("./domain/kernel-boot-tracker.js");
    const degradedRaw = readOpenRigEnv("OPENRIG_KERNEL_DEGRADED_MS");
    const degradedTimeoutMs = degradedRaw && /^\d+$/.test(degradedRaw)
      ? parseInt(degradedRaw, 10)
      : undefined;
    // One tracker for the daemon's life: a boot that stopped at auth_blocked runs again on it (retryKernelBoot, with these
    // same deps), so every status reader sees it move.
    const kernelBootDeps: import("./domain/kernel-boot.js").KernelBootDeps & { tracker: import("./domain/kernel-boot-tracker.js").KernelBootTracker } = {
      // The daemon's one tracker carries what's to say about this home's tmux server (the boot no longer makes it).
      tracker: new KernelBootTracker({ eventBus, sessionRegistry, rigRepo, degradedTimeoutMs,
        ...(tmuxServerNote ? { tmuxServerNote } : {}) }),
      rigRepo,
      sessionRegistry,
      eventBus,
      bootstrapOrchestrator,
      specsDir: nodePath.resolve(nodePath.dirname(fileURLToPath(new URL(import.meta.url))), "..", "specs"),
      // V0.3.1 slice 05 — kernel members run against the operator's
      // workspace, not the daemon installation tree. Without this
      // cwdOverride, BootstrapOrchestrator refuses with
      // "cwd is inside the OpenRig installation". Use the resolved
      // workspace.root setting as the per-operator default; a new kernel
      // works in its `kernel` folder (prepareNewKernelCwd).
      cwdOverride: runtimeSettings.workspaceRoot,
      degradedTimeoutMs,
      // A kernel a reboot left down comes back the way `rig up kernel --existing` brings it back.
      // Synchronous, so the restore is registered before any request can ask for the same one.
      restoreLostKernel: (rigId, interrupted) =>
        restoreExistingRigUnattended({ rigRepo, snapshotRepo, snapshotCapture, restoreOrchestrator, runtimeAdapters: runtimeAdaptersMap, tmuxAdapter }, rigId, (p) => fs.existsSync(p), interrupted),
      probeKernelSession: (name) => tmuxAdapter.probeSession(name),
      detachedAtStart,
      ...(tmuxServerNote ? { tmuxServerNote } : {}),
    };
    kernelBootTracker = await bootKernelIfNeeded(kernelBootDeps);
    retryKernelBoot = kernelBootRetry(kernelBootDeps);
    try {
      // eslint-disable-next-line no-console
      console.log(`kernel-boot: tracker-state=${kernelBootTracker.getStatus().kernelState}`);
    } catch { /* logging must never throw */ }
  } catch (err) {
    try {
      // eslint-disable-next-line no-console
      console.warn(`kernel-boot: skipped due to error: ${err instanceof Error ? err.message : String(err)}`);
    } catch { /* logging must never throw */ }
  }
  // An upgraded install's operator keeps the guidance it launched with (a native resume replays no startup file): when the
  // shipped guidance changed, OpenRig tells it once, as a row, in the background so the start never waits on it.
  void import("./domain/operator-guidance-notice.js").then(({ noticeOperatorGuidance }) => noticeOperatorGuidance({
    rolePath: nodePath.resolve(nodePath.dirname(fileURLToPath(new URL(import.meta.url))), "..", "specs", "rigs", "launch", "kernel", "agents", "operator", "agent", "guidance", "role.md"),
    stateFile: nodePath.join(OPENRIG_HOME, "state", "operator-guidance.json"),
    kernelExisted,
    create: (row) => queueRepoInstance.create(row),
  })).then((outcome) => { if (outcome === "sent" || outcome === "failed") console.log(`operator-guidance: ${outcome}`); }).catch(() => { /* never affects the start */ });

  // #2940: a seat that declares keep_alive is relaunched when it falls while the daemon runs. Built after the boot
  // reconcile and the kernel boot, which keeps boot-time recovery (a kernel's restore registered here makes the
  // supervisor leave that rig alone); it acts only on its own ticks, from when index.ts starts it after the listener
  // binds, and it stops first at shutdown. Its launch is the one-seat launch `rig seat start` uses, with the same adapters.
  const keepAliveSupervisor = new KeepAliveSupervisor({
    db, eventBus, reconciler, restoreOrchestrator, adapters: runtimeAdaptersMap,
    fsOps: { exists: (p: string) => fs.existsSync(p) },
  });

  // Discovery services
  const tmuxScanner = new TmuxDiscoveryScanner({ tmuxAdapter });
  const sessionFingerprinter = new SessionFingerprinter({
    cmuxAdapter, tmuxAdapter, fsExists: (p: string) => fs.existsSync(p),
  });
  const sessionEnricher = new SessionEnricher({
    fsExists: (p: string) => fs.existsSync(p),
    fsReaddir: (p: string) => fs.readdirSync(p),
  });
  const discoveryRepo = new DiscoveryRepository(db);
  const discoveryCoordinator = new DiscoveryCoordinator({
    scanner: tmuxScanner, fingerprinter: sessionFingerprinter, enricher: sessionEnricher,
    discoveryRepo, sessionRegistry, eventBus,
  });
  // W2a-1 — producer wiring: the live occupant generation resolves synchronously from the shipped
  // occupant-tenure ledger. generation_uuid CHANGES for a new occupant and persists only within one
  // tenure (a same-session relaunch is a continuation with no new generation); node_id is the stable-
  // across-handover key, not this. null = UNKNOWN, honored by the store as abstain (never a stale claim
  // rendered live). No tmux exec — a better-sqlite3 read on the hot path.
  const agentActivityStore = new AgentActivityStore({
    db,
    eventBus,
    resolveOccupantGeneration: (nodeId) => sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (nodeId, generation) =>
      sessionRegistry.isOccupantGenerationRegistered(nodeId, generation),
    isOccupantContinuedByAdoption: (nodeId, generation) =>
      sessionRegistry.isOccupantContinuedByAdoption(nodeId, generation),
  });
  // A usage limit recorded before the hold store existed (an upgrade), or while the daemon was down, and still in force for
  // a Claude Code or Codex seat's current occupant, is read into a hold once, by the store's own restart read (the one the
  // activity oracle restores the limit with).
  try {
    providerHoldReconciler.seed(providerHoldSeedSeats(db), (seat) => agentActivityStore.latestHeldUsageLimit(seat));
  } catch (err) {
    console.error("Provider holds: the recorded usage limits could not be read at startup; holds start from new reports:", err);
  }
  // The pickup rule's reading of a person's answered permission-prompt waits: one reader for the queue and every view.
  const personWaitReader = (sessionName: string, sinceMs: number, untilMs: number) =>
    agentActivityStore.endedPersonWaits({ sessionName, sinceMs, untilMs });
  // Context usage store — constructed ahead of the refresher + ClaimService so the
  // Claude status-line sidecar reader can be injected into BOTH: FR-3
  // adoption-boundary capture (ClaimService) and FR-4 snapshot null-fill (refresher).
  // Also threaded through WhoamiService + routes below (same single instance).
  const { ContextUsageStore } = await import("./domain/context-usage-store.js");
  const codexObservationHomes: CodexObservationHomeCache = new Map();
  const contextUsageStore = new ContextUsageStore(db, {
    stateDir: OPENRIG_HOME,
    runnerObservations: agentActivityStore,
    codexHome: configuredCodexHome,
    resolveCodexObservationHome: (sessionName, pass) => {
      // One lister per seat; share the adapter's base identity so home and readiness checks
      // can reuse a table. The post-read recheck takes only a table begun after its own call, so after the home read and
      // its second pane lookup; in a gathered poll the seats waiting at that point share one such table.
      const listProcesses = pass?.lister(defaultListProcessesOrThrow);
      return codexObservationHomeForSession(db, sessionName, {
        cache: codexObservationHomes,
        observe: async (target, fresh) => {
          const observed = await observeCodexPaneProcess({ target, tmux: tmuxAdapter,
            listProcesses: listProcesses ? () => listProcesses({ begunAfterCall: fresh === true })
              : () => fresh ? modelCensus.listFresh() : modelCensus.list() });
          return observed ? { pid: observed.process.pid, fingerprint: observed.fingerprint } : null;
        },
        readHome: async pid => (await readRunningCodexHomes([pid])).get(pid),
      });
    },
    // GHOST-STAGE (c-id): reject context readings from before the live occupant booted (prior
    // generation) so a frozen pre-handover sample can't drive the threshold. null = UNKNOWN (inert).
    resolveOccupantBootAt: (nodeId) => sessionRegistry.currentOccupantTenure(nodeId)?.bootAt ?? null,
    resolveOccupantGeneration: (nodeId) => sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null,
  });
  // Shared, read-only current-occupant record path: reporting does not depend on a pin or transport.
  const { CurrentModelReader } = await import("./domain/model-divergence/current-model-reader.js");
  const { CodexThreadIdResolver: ModelThreadResolver } = await import("./domain/codex-thread-id.js");
  const { readThreadIdAcrossHomes } = await import("./domain/model-divergence/codex-thread-homes.js");
  const modelThreads = new ModelThreadResolver({ defaultHome: daemonHome, codexHome: configuredCodexHome });
  // A seat with its own CODEX_HOME logs its threads there. The read is gated by the process's identity, so after the
  // daemon's home each declared seat home is tried.
  const seatModelThreads = new Map<string, InstanceType<typeof ModelThreadResolver>>();
  const modelThreadsFor = (home: string) => {
    let resolver = seatModelThreads.get(home);
    if (!resolver) { resolver = new ModelThreadResolver({ defaultHome: daemonHome, codexHome: home }); seatModelThreads.set(home, resolver); }
    return resolver;
  };
  const currentModelReader = new CurrentModelReader({
    sessions: sessionRegistry, identities: new SeatIdentityStore(db), context: contextUsageStore, runnerObservations: agentActivityStore,
    census: modelCensus,
    readAllPaneProcesses: tmuxAdapter.supportsPaneProcessBatch ? () => tmuxAdapter.readAllPaneProcesses() : undefined,
    native: {
      getPanePid: async (target) => tmuxAdapter.getPanePid ? tmuxAdapter.getPanePid(target) : null,
      listProcesses: () => modelCensus.list(),
      readThreadIdByPid: async (pid, identity) => readThreadIdAcrossHomes(
        [modelThreads, ...declaredRuntimeHomes(db, "codex").filter(home => home !== configuredCodexHome).map(modelThreadsFor)], pid, identity),
    },
    codexRollout: (threadId, sessionName, reporting) => reporting
      ? contextUsageStore.readObservedCodexTranscriptPathForSession(threadId, sessionName)
      : contextUsageStore.readObservedCodexAndNormalize({ threadId, sessionName }).then(usage => usage.transcriptPath),
    piRunner: (sessionName, runtime) => (runtime === "omp" ? ompAdapter : piAdapter).readRunnerSidecar(sessionName),
    ompTuiState: sessionName => ompTuiAdapter.readSeatState(sessionName),
  });
  const { HealthProjectionService, LiveContextHealthSource } = await import("./domain/health-detectors.js");
  const healthSettingsStore = new ContextPackSettingsStore();
  const contextHealthSource = new LiveContextHealthSource({
    db,
    rigRepo,
    sessionRegistry,
    contextUsageStore,
    resolveContextPressurePolicy: () => healthSettingsStore.resolveContextPressurePolicy(),
  });
  const healthPolicy = new HealthPolicyStore(OPENRIG_HOME, () => healthSettingsStore.resolveContextPressurePolicy());
  const healthCheckpoints = new HealthCheckpointSource(OPENRIG_HOME, queueRepoInstance, healthPolicy, undefined, healthSettingsStore.resolveOne("workspace.root").value as string);
  const rigModeStore = new RigModeStore(db);
  const operatingPosture = new OperatingPostureService(db, rigModeStore,
    () => healthSettingsStore.resolveOne("workspace.root").value as string,
    configuredCatalogPath(healthSettingsStore));
  const passiveCeremony = new PassiveCeremonySource(healthSettingsStore.resolveOne("workspace.root").value as string, queueRepoInstance, healthPolicy, undefined, healthCheckpoints, { reader: operatingPosture, instanceId: OPENRIG_HOME });
  const { SavedSettingsHealthSource } = await import("./domain/saved-settings-health.js");
  const savedSettingsHealth = new SavedSettingsHealthSource({
    db,
    sessionRegistry,
    tmux: { getPanePid: async (target) => tmuxAdapter.getPanePid ? tmuxAdapter.getPanePid(target) : null },
    observeModels: (nodes, listProcesses) => currentModelReader.observeInventory(nodes, listProcesses),
  });
  const healthProjection = new HealthProjectionService([contextHealthSource, savedSettingsHealth, healthCheckpoints, passiveCeremony], () => healthPolicy.read(), (record) => operatingPosture.forHealth(record));
  const healthDiagnosis = new HealthDiagnosisService({ queue: queueRepoInstance, projection: healthProjection, policy: healthPolicy,
    authority: (record) => healthAuthority(healthSettingsStore.resolveOne("workspace.root").value as string, healthCheckpoints, record),
    resolveEvidence: (path, finding) => readHealthArtifact(finding.operatingPosture?.context?.paths?.project ?? healthSettingsStore.resolveOne("workspace.root").value as string, path),
    humanReadiness: (address) => healthHumanReadiness(OPENRIG_HOME, address, deps.gatewaySubsystem?.status().state === "active"),
  });
  // OPR.0.4.3.20 FR-4 — inject contextUsageStore so refresh() can null-fill a
  // Claude token from the sidecar during periodic/manual snapshot refresh.
  // #421 — the pane's current Claude process start time; a sidecar sampled earlier is not this
  // process's, so capture and null-fill skip it.
  const claudeProcessStartedAt = (sessionName: string) => observeClaudePaneStartedAt({ target: sessionName, tmux: tmuxAdapter });
  const resumeMetadataRefresher = new ResumeMetadataRefresher({ sessionRegistry, tmuxAdapter, contextUsageStore, claudeProcessStartedAt,
    claudeStartedAtForPass: (pass) => (sessionName) => observeClaudePaneStartedAt({ target: sessionName, tmux: tmuxAdapter,
      listProcesses: pass.lister(listNativeProcessesOrThrow, listNativeProcesses) }), codexHome: configuredCodexHome,
    seatHome: (nodeId, runtime) => seatRuntimeHome(db, nodeId, runtime).home,
    onResumeProven: (sessionId, process) => { restoreOrchestrator.settleUnprovenResume(sessionId, process); },
    resumeProofWanted: (sessionId) => restoreOrchestrator.unprovenResumePending(sessionId) });
  const claimService = new ClaimService({
    db, rigRepo, sessionRegistry, discoveryRepo, eventBus, tmuxAdapter, transcriptStore,
    claudeContextProvisioner: claudeAdapter,
    // OPR.0.4.3.20 FR-3 — adoption-boundary resume-token capture deps
    // (Claude sidecar reader + Codex thread-id capturer, both reuse).
    contextUsageStore,
    claudeProcessStartedAt,
    resumeTokenCapturer: resumeMetadataRefresher,
    // OPR.0.4.6.PI1 FR-6 — pi-runner sidecar reader (the adapter exposes it).
    piRunnerStateStore: piAdapter,
    ompRunnerStateStore: ompAdapter,
    ompTuiStateStore: { readSessionFile: session => ompTuiAdapter.readLiveSessionFile(session) },
  });
  const selfAttachService = new SelfAttachService({
    db, rigRepo, podRepo, sessionRegistry, eventBus, tmuxAdapter, transcriptStore,
    verifyOmpAdoptedStorage: session => ompTuiAdapter.verifyAdoptedStorage(session),
    tmuxServer: tmuxSelection,
    claudeContextProvisioner: claudeAdapter,
    // OPR.0.4.3.28 B3 — echo the resolved activity url+token into the self-attach
    // response env so the caller's shell can produce activity signal.
    activityEnv: { url: resolvedActivityHookUrl, token: resolvedActivityHookToken },
  });
  const rigLifecycleService = new RigLifecycleService({
    db, rigRepo, sessionRegistry, discoveryRepo, eventBus, queueRepo: queueRepoInstance, tmuxAdapter,
  });
  const rigExpansionService = new RigExpansionService({ db, rigRepo, eventBus, nodeLauncher, podInstantiator, sessionRegistry });

  const specReviewService = new SpecReviewService();

  // (ContextUsageStore is constructed above, ahead of ClaimService, for FR-3.)
  const whoamiService = new WhoamiService({ db, rigRepo, sessionRegistry, transcriptStore, contextUsageStore });
  const nodeCmuxService = new NodeCmuxService(rigRepo, sessionRegistry, cmuxAdapter, tmuxAdapter);
  // #763 — Codex usage-limit banner detector. The reactive tap only accepts a
  // typed at_limit hook row and no hook producer emits one for Codex, so the
  // structural sweep reports what the seat itself shows. Attached late (rather
  // than constructed with) so service construction order is untouched.
  {
    const { observeCodexLimitBanner } = await import("./domain/provider/codex-limit-banner.js");
    seatStructuralActivityService.attachCodexLimitBanner((sessionName, banner, observedAt) => {
      // Recorded for the tap and the wake as before, and held by the activity oracle, so the wall reads the limit.
      observeCodexLimitBanner({
        store: agentActivityStore,
        resolveGeneration: (s) => sessionRegistry.currentOccupantGenerationForSession(s),
        oracle: seatActivityService,
        sessionName,
        banner,
        observedAt,
      });
    });
  }
  const { SeatAttentionReconciler, attentionProbeSend } = await import("./domain/seat-attention-reconciler.js");
  const seatAttentionReconciler = new SeatAttentionReconciler({
    sessionRegistry, eventBus, agentActivityStore, db, tmux: tmuxAdapter,
    settlePermissionPrompt: (sessionName) => seatActivityService.settlePermissionPrompt(sessionName),
    reconcileRestoreOutcome: (rigId, nodeId) => restoreOrchestrator.reconcileNodeRuntimeTruth(rigId, nodeId, runtimeAdaptersMap),
    sendVerify: attentionProbeSend(() => deps.sessionTransport),
    capture: async (session, opts) => {
      const transport = deps.sessionTransport;
      if (!transport) return { ok: false, sessionName: session, error: "transport_unavailable" };
      return transport.capture(session, opts);
    },
  });
  restoredSeatActivity = (sessionName, state) => {
    void seatAttentionReconciler.onSeatActivity(sessionName, state)
      .catch(error => console.warn(`Restored-seat reconcile: ${error instanceof Error ? error.name : typeof error}`));
  };
  eventBus.subscribe(event => {
    if (event.type !== "restore.completed" && event.type !== "restore.subset_completed") return;
    void seatAttentionReconciler.onRestoreCompleted(event.rigId)
      .catch(error => console.warn(`Restored-seat reconcile: ${error instanceof Error ? error.name : typeof error}`));
  });

  // Capture compatibility before the spec-library initializer creates the primary directory.
  const userSpecLibraryRoot = getDefaultOpenRigPath("specs");
  const compatibleSpecLibraryRoot = getCompatibleOpenRigPath("specs");


  const deps: AppDeps = {
    ...(hostHold.path ? { hostHoldState: () => (hostHold.current() ? "held" as const : "clear" as const) } : {}),
    environmentDriver,
    environmentArtifactRoot: nodePath.join(runtimeSettings.workspaceRoot, "artifacts", "environments"),
    environmentStateRoot: nodePath.join(OPENRIG_HOME, "state", "environment-checkpoints"),
    databaseWarnings,
    rigRepo,
    sessionRegistry,
    daemonLifecycleStore,
    daemonBootEpoch,
    eventBus,
    nodeLauncher,
    startupOrchestrator,
    armSeatContinuity: (rigId, nodeId) => persistedArmSeatContinuity ? persistedArmSeatContinuity(rigId, nodeId) : Promise.resolve(null),
    tmuxAdapter,
    tmuxOptionDefaults,
    sessionEnv: launchSessionEnv,
    runtimeSessionEnv,
    cmuxAdapter,
    snapshotCapture,
    snapshotRepo,
    // Slice-04 OPR.0.5.0.4: production provider service — getReadModel over the codex-auth reader
    // + node-inventory across rigs; precheck via the pure gate; switch honest-interim (D seam).
    // C3: the Claude statusline provider_usage cache lane. Cache files are seat-keyed and the
    // reader normalizes valid subscription windows. Live-seat fallback is owned by provider-collect.
    providerService: new ProviderServiceImpl({
      db,
      listRigs: () => rigRepo.listRigs(),
      collectClaudeSignals: () => collectClaudeSignalsFromProviderUsageDirectory(
        providerUsageDirectory(OPENRIG_HOME),
        undefined,
        legacyProviderUsageDirectory(OPENRIG_HOME),
      ),
      agentActivityStore,
      // #3625: the plan and apply read each seat's activity as rig ps shows it: a live hook, else the cached pane reading,
      // with fresh terminal motion lifting idle or unknown to running.
      seatActivity: (sessionName: string) => readSeatActivityAsRigPs({ hooks: agentActivityStore, structural: seatStructuralActivityService,
        motion: seatActivityService, runtimeOf: (s) => sessionRegistry.findResumeContextByName(s)?.runtime ?? null }, sessionName),
      // A Claude seat switch checks what would outrank the seat's own token before it stops anything.
      claudePrecedence: (nodeId: string, opts?: { storedLogin?: boolean }) => claudeManagedLaunch.credentialPrecedence(nodeId, opts),
      // Slice 01: Codex and Claude usage windows, off unless provider.usage_windows is on (read per call). The native
      // readers (Codex's app-server; Claude's auth status, for identity) run only on an explicit refresh, with the
      // PATH, HOME, CODEX_HOME and CLAUDE_CONFIG_DIR a seat session gets. Claude's windows are the seats' status-line
      // samples (usage_samples), read on every view.
      usageWindows: {
        enabled: () => new ContextPackSettingsStore().resolveOne("provider.usage_windows").value === true,
        windows: new CodexUsageWindows({ read: codexUsageReader({ launchPath: process.env.PATH, home: daemonHome, codexHome }),
          store: new ProviderAccountReadingsStore(db) }),
        claudeTokens: new ClaudeTokenUsage({ read: claudeTokenUsageReader({ launchPath: process.env.PATH }),
          store: new ProviderAccountReadingsStore<ClaudeTokenIdentity>(db, "claude") }),
        claude: new ClaudeUsageWindows({
          readIdentity: claudeAuthStatusReader({ launchPath: process.env.PATH, home: daemonHome, claudeConfigDir: process.env.CLAUDE_CONFIG_DIR }),
          listSamples: () => latestClaudeWindowSamples(db),
        }),
      },
    }),
    restoreOrchestrator,
    keepAliveSupervisor,
    resumeMetadataRefresher, // OPR.0.4.3.20 FR-4 — manual snapshot refresh-before-serialize
    rigSpecExporter,
    rigSpecPreflight,
    rigInstantiator,
    packageRepo,
    installRepo,
    installEngine,
    installVerifier,
    bootstrapOrchestrator,
    bootstrapRepo,
    discoveryCoordinator,
    discoveryRepo,
    claimService,
    selfAttachService,
    rigLifecycleService,
    rigExpansionService,
    // Slice 15 — SeatActivityService owns the `terminal-active` primitive
    // (tmux byte-stream). Wired into PsProjectionService so `rig ps`
    // + UI surfaces read the latest observation per seat. NEVER reads
    // queue/assignment state (non-inference contract; see slice 15 IMPL-PRD §2.3).
    seatActivityService,
    seatStructuralActivityService,
    seatIdentityReconciler,
    // OPR.0.4.4.21 — agentActivity feeds the rig-rollup attention
    // predicate's needs_input signal (synchronous events lookup only).
    psProjectionService: new PsProjectionService({ db, seatActivity: seatActivityService, agentActivity: agentActivityStore, structuralActivity: seatStructuralActivityService }),
    upRouter: new UpCommandRouter({
      fsOps: {
        exists: (p: string) => fs.existsSync(p),
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        readHead: (p: string, bytes: number) => { const fd = fs.openSync(p, "r"); const buf = Buffer.alloc(bytes); fs.readSync(fd, buf, 0, bytes, 0); fs.closeSync(fd); return buf; },
      },
    }),
    teardownOrchestrator: new RigTeardownOrchestrator({
      db, rigRepo, sessionRegistry, tmuxAdapter, snapshotCapture, eventBus, resumeMetadataRefresher, serviceOrchestrator,
      claudeCollectorAssetPath,
      stopDeclaredWatchdogs: (rigId) => { declaredWatchdogs.stopForRigDown(rigId); },
      releaseClaimedSession: async (sessionId) => {
        const released = await rigLifecycleService.unclaimSession(sessionId);
        return released.ok ? { ok: true } : { ok: false, error: released.error };
      },
    }),
    podInstantiator,
    podBundleSourceResolver,
    runtimeAdapters: runtimeAdaptersMap,
    transcriptStore,
    runnerChannel,
    codexHookList: (cwd, home) => readCodexHookList({ cwd, codexHome: home, launchPath: process.env.PATH, home: daemonHome }),
    codexRunningHomes: readRunningCodexHomes,
    sessionTransport: (() => {
      const t = new SessionTransport({
        // A Claude dialog the seat itself reports (its own current process's `waiting`) holds a send, as a recognised one does.
        // Bracketed by fresh process reads (a census that begins now) before and after: the verified PID still holds the
        // verdict's own start time, so a reused PID's leftover file can't hold a send.
        claudeDialogOwnsInput: (nodeId, sessionName) => {
          // The PID and start the censuses check, read again after each: a verdict that moved to another process meanwhile
          // means the report isn't the checked process's, so it holds nothing.
          const identity = () => {
            const verdict = selfReportIdentities.getForNode(nodeId);
            const pid = verifiedSelfReportPid(verdict, sessionName);
            return { pid, startedAt: pid !== undefined ? verdict?.evidence.observedPidStartedAt ?? undefined : undefined };
          };
          const { pid, startedAt } = identity();
          return claudeDialogHeldByCurrentProcess({ pid, startedAt, identity,
            census: async () => (await readProcessTableCensusNow()).rows,
            owns: () => seatActivityService.claudeDialogOwnsInput(nodeId, sessionName) });
        },
        runnerChannel,
        contextUsageStore,
        db,
        rigRepo,
        sessionRegistry,
        tmuxAdapter,
        agentActivityStore,
        eventBus,
        hookBridge,
        slowOpRecorder,
        activityEndpointFile: () => readActivityEndpointFile(OPENRIG_HOME),
        captureObserver: shadow.capture?.observer,
        runtimeAdapters: runtimeAdaptersMap,
        // transport.verify_input_box, read at each verified Claude Code or Codex send (absent or unreadable = off).
        verifyInputBox: () => {
          try { return new ContextPackSettingsStore().resolveOne("transport.verify_input_box").value === true; } catch { return false; }
        },
        // transport.draft_delivery, read on every ordinary Claude Code or Codex send: only a readable refuse opts out.
        deliverOverDraft: () => draftDeliveryAllows(() =>
          readDraftDeliverySetting(() => new ContextPackSettingsStore().resolveOne("transport.draft_delivery").value)),
      });
      // Its wake record is attached before anything can send through it: the queue below, and the hook bridge's sweep,
      // whose first typed fallback can come before the rest of startup finishes.
      t.attachWakeGate(wakeGate);
      // PL-004 Phase A revision (R1): wire QueueRepository's wake-path so
      // create / handoff / handoff-and-complete nudge by default.
      permissionReadTransport = t;
      queueRepoInstance.attachTransport(t);
      // PL-004 Phase B: wire classifier-lease-manager liveness check from
      // the sessions table. Lease holder is "alive" iff there is at least
      // one row in `sessions` with session_name == classifierSession AND
      // status == 'running'.
      classifierLeaseManagerInstance.attachIsAlive((classifierSession: string): boolean => {
        try {
          classifierSession = physicalSessionName(db, classifierSession);
          const row = db
            .prepare(
              `SELECT 1 FROM sessions WHERE session_name = ? AND status = 'running' LIMIT 1`,
            )
            .get(classifierSession) as { 1: number } | undefined;
          return row !== undefined;
        } catch {
          // Conservative: on lookup error, treat as alive (do not falsely
          // trigger deadness-based lease expiry).
          return true;
        }
      });
      // The previous process's deliveries are settled first: the sweep below is the first thing in this process that can
      // take a claim, and it starts before the server binds, so a later recovery could overwrite a live claim's result.
      t.guardedDelivery?.recover();
      // Slice 13: messages queued for a hook bridge that has no live arm are typed after the bound; claimed batches whose
      // waiter is gone without an ack become indeterminate.
      setInterval(() => { void t.sweepHookBridge().catch(() => {}); }, 5_000).unref();
      return t;
    })(),
    chatRepo: new ChatRepository(db),
    streamStore,
    streamIntakeCoordinator: new StreamIntakeCoordinator({
      db,
      eventBus,
      streamStore,
      queueRepo: queueRepoInstance,
      destination: () => String(new ContextPackSettingsStore().resolveOne("stream.intake").value),
    }),
    slowOpRecorder,
    mutationTrace,
    queueRepo: queueRepoInstance,
    inboxHandler: new InboxHandler(db, eventBus, queueRepoInstance),
    outboxHandler: outboxHandlerInstance,
    // Wake on a send: the seat's standby wake (the queue's and the watchdog's), then the ordinary guarded send once it runs.
    standbySends: new StandbySends({ db,
      wakeStandby: (destination, owed) => seatColdStarter.wakeStandby(destination, owed),
      wakeRefusal: (destination) => seatColdStarter.standbyWakeRefusal(destination),
      // The one held-message pass, which the draft-held messages use too.
      deliverKept: (session) => queueRepoInstance.deliverStandbyKeptMessages(session),
      deliveryTarget: (session) => deps.sessionTransport?.deliveryTarget(session) ?? null,
      wakeGate }),
    shadowCapture: shadow.capture,
    shadowCaptureError: shadow.error,
    classifierLeaseManager: classifierLeaseManagerInstance,
    codexConfigChanges,
    projectClassifier: new ProjectClassifier(db, eventBus, classifierLeaseManagerInstance),
    classificationAttemptLedger: new ClassificationAttemptLedger(db, classifierLeaseManagerInstance),
    viewProjector: viewProjectorInstance,
    watchdogJobsRepo: watchdogJobsRepoInstance,
    watchdogHistoryLog: watchdogHistoryLogInstance,
    wakeResolveService: new WakeResolveService({
      listSessionsBySeat: (seat: string) =>
        db
          .prepare(
            WAKE_SESSIONS_SQL,
          )
          .all(seat) as WakeSessionRow[],
    }),
    askService: (() => {
      // P19 A5 (finding graduated): inject seatActivity like the attention path
      // (line ~919) — one terminalActive truth, never two divergent projections.
      const psProjectionService = new PsProjectionService({ db, seatActivity: seatActivityService, agentActivity: agentActivityStore, structuralActivity: seatStructuralActivityService });
      const execDep = (cmd: string, args: string[]): Promise<{ stdout: string; exitCode: number }> =>
        new Promise((resolve) => {
          execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
            if (err && typeof (err as NodeJS.ErrnoException).code === "string" && (err as NodeJS.ErrnoException).code === "ENOENT") {
              resolve({ stdout: "", exitCode: 2 });
              return;
            }
            const exitCode = err ? (err as { code?: number }).code ?? 1 : 0;
            resolve({ stdout: stdout ?? "", exitCode: typeof exitCode === "number" ? exitCode : 1 });
          });
        });
      const chatRepoForAsk = new ChatRepository(db);
      const historyQuery = new HistoryQuery({
        transcriptsRoot: transcriptStore.enabled
          ? (transcriptsPath ?? getCompatibleOpenRigPath("transcripts"))
          : getCompatibleOpenRigPath("transcripts"),
        exec: execDep,
        claudeProjectsRoots: () => [
          nodePath.join(claudeHome, "projects"),
          ...declaredRuntimeHomes(db, "claude-code").map((home) => nodePath.join(home, "projects")),
          nodePath.join(daemonHome, ".claude", "projects"),
        ],
        chatSearchFn: (rigId: string, keywords: string[]) =>
          chatRepoForAsk.searchChat(rigId, keywords).map((m) => ({
            sender: m.sender,
            body: m.body,
            createdAt: m.createdAt,
          })),
      });
      return new AskService({
        psProjectionService,
        rigRepo,
        historyQuery,
        transcriptsEnabled: transcriptStore.enabled,
        whoamiService,
      });
    })(),
    whoamiService,
    nodeCmuxService,
    agentActivityStore,
    seatAttentionReconciler,
    activityHookToken: resolvedActivityHookToken,
    hookBridge,
    contextUsageStore,
    currentModelReader,
    healthProjection,
    healthDiagnosis,
    healthPolicy,
    healthCheckpoints,
    serviceOrchestrator,
    composeAdapter,
    kernelBootTracker,
    retryKernelBoot,
    specReviewService,
    specLibraryService: (() => {
      const userSpecsRoot = userSpecLibraryRoot;
      const legacySpecsRoot = compatibleSpecLibraryRoot;
      try { fs.mkdirSync(userSpecsRoot, { recursive: true }); } catch { /* best-effort */ }
      // From src/ or dist/, ../specs points to packages/daemon/specs/
      const builtinSpecsRoot = nodePath.resolve(import.meta.dirname, "../specs");
      const roots: Array<{ path: string; sourceType: "builtin" | "user_file" }> = [
        { path: userSpecsRoot, sourceType: "user_file" },
      ];
      if (legacySpecsRoot !== userSpecsRoot && fs.existsSync(legacySpecsRoot)) {
        roots.push({ path: legacySpecsRoot, sourceType: "user_file" });
      }
      // Only add builtin root if it exists
      if (fs.existsSync(builtinSpecsRoot)) {
        roots.unshift({ path: builtinSpecsRoot, sourceType: "builtin" });
      }
      const lib = new SpecLibraryService({ roots, specReviewService });
      lib.scan();
      return lib;
    })(),
    // Plugin reverse usage must cover the same built-in, user, and legacy roots as the spec library.
    // bug-fix slice plugin-discovery-respects-openrig-home: route the
    // openrigPluginsDir through the OPENRIG_HOME-aware resolver so
    // discovery + vendor (which already uses the helper at line 428)
    // resolve to the same root. Operator-level test isolation + the
    // slice 22 populated-VM-env story both depend on this symmetry.
    // Provider caches belong to their selected provider homes, not OPENRIG_HOME.
    pluginDiscoveryService: new PluginDiscoveryService({
      openrigPluginsDir: getDefaultOpenRigPath("plugins"),
      claudeCacheDir: nodePath.join(claudeHome, "plugins", "cache"),
      codexCacheDir: nodePath.join(codexHome, "plugins", "cache"),
      specLibraryDir: userSpecLibraryRoot,
      additionalSpecLibraryDirs: [
        nodePath.resolve(import.meta.dirname, "../specs"),
        compatibleSpecLibraryRoot,
      ],
    }),
    // Slice 28 Checkpoint C-3 — skillLibraryDiscoveryService is constructed
    // AFTER filesAllowlist resolution below (deps.skillLibraryDiscoveryService
    // assignment near filesAllowlist binding).
    // Shared context library backing the delivery-free context routes.
    contextPackLibrary,
    // PL-016 — agent_image typed primitive. Shared library + capturer
    // + spec-roots supplier across /api/agent-images/* and the
    // PodRigInstantiator's session_source: mode: agent_image dispatch.
    agentImageLibrary,
    snapshotCapturer,
    // Slice 09 (OPR.0.3.2.9) — operator-context-mode bindings store
    // (typed primitive on the shared db handle; HG-5: no parallel store).
    rigModeStore,
    operatingPosture,
    agentImageSpecRoots: () => {
      // Spec-library roots scanned by the evidence guard. v0: user
      // specs under ~/.openrig/specs + workspace-local specs root
      // (from the SettingsStore-resolved workspace.specsRoot).
      const userSpecsRoot = getDefaultOpenRigPath("specs");
      const roots: string[] = [userSpecsRoot];
      try {
        const settingsStore = new ContextPackSettingsStore();
        const cfg = settingsStore.resolveConfig();
        if (cfg.workspaceSpecsRoot && cfg.workspaceSpecsRoot !== userSpecsRoot) {
          roots.push(cfg.workspaceSpecsRoot);
        }
      } catch { /* settings unavailable */ }
      return roots;
    },
  };
  Object.assign(deps, { watchdogAutoRegistration });
  standbySends = deps.standbySends;

  // Copy bundled reference docs to ~/.openrig/reference/ so agents can find them at a stable path
  try {
    const bundledDocsDir = nodePath.resolve(import.meta.dirname, "../docs/reference");
    if (fs.existsSync(bundledDocsDir)) {
      const referenceDir = getDefaultOpenRigPath("reference");
      fs.mkdirSync(referenceDir, { recursive: true });
      for (const file of fs.readdirSync(bundledDocsDir)) {
        if (file.endsWith(".md")) {
          fs.copyFileSync(nodePath.join(bundledDocsDir, file), nodePath.join(referenceDir, file));
        }
      }
    }
  } catch { /* best-effort — reference docs are not critical to daemon operation */ }

  // OPR.0.4.8.3 — materialize the packaged built-in policies as read-only
  // inspection copies at $OPENRIG_HOME/reference/policies/builtin/ (same
  // best-effort posture as the reference docs above; ../policies/builtin
  // resolves from the compiled dist in BOTH the repo-run and assembled layouts)
  try {
    materializeBuiltinPolicyReference({
      bundledDir: nodePath.resolve(import.meta.dirname, "../policies/builtin"),
      targetDir: getDefaultOpenRigPath(nodePath.join("reference", "policies", "builtin")),
    });
  } catch { /* best-effort — inspection copies are not critical to daemon operation */ }

  // PL-004 Phase C — watchdog policy engine + scheduler. Wired here
  // (after deps construction) so the engine can dispatch deliveries
  // through the live SessionTransport. Scheduler is started by
  // index.ts after listen() so the daemon's HTTP surface is ready
  // before the scheduler's first tick.
  // PL-004 Phase D — workflow runtime + workflow-keepalive policy.
  // Workflow runtime is constructed first; then the watchdog policy
  // engine is constructed with workflow-keepalive injected via
  // additionalPolicies (orch-ratified Phase D extension point per
  // slice IMPL § Write Set / § Driver Handoff Contract).
  const queueRepoForWorkflow = deps.queueRepo;
  let workflowRuntime: WorkflowRuntime | undefined;
  let workflowExceptionEnsurer:
    | import("./domain/workflow-exception-escalation.js").EnsureStuckExceptionItem
    | undefined;
  if (queueRepoForWorkflow) {
    workflowRuntime = new WorkflowRuntime({
      guidanceLibrary: contextPackLibrary,
      db,
      eventBus,
      queueRepo: queueRepoForWorkflow,
      // OPR.0.4.6.WF1 FR-3: instantiate/handoff auto-arm the
      // per-instance workflow-keepalive job in-txn; terminal disarms.
      watchdogJobsRepo: watchdogJobsRepoInstance,
      // OPR.0.4.6.WF5 FR-2: the maturity dial — host default read LIVE
      // per exception from the settings twin (dial flips affect future
      // items only, never retroactive re-routing).
      exceptionDial: {
        hostDefault: () => {
          const v = new ContextPackSettingsStore().resolveOne("workflow.exception_routing")
            .value as string | undefined;
          return v === "orchestrator" || v === "human_only" ? v : null;
        },
        humanFallbackSeat: resolveWorkflowHumanDestination,
      },
    });
    deps.workflowRuntime = workflowRuntime;

    // OPR.0.4.6.WF5 FR-2 class (b): the shared detection-time exception
    // ensurer — sweep + keepalive both call it; dedup by occurrence tags.
    {
      const { makeEnsureStuckExceptionItem } = await import(
        "./domain/workflow-exception-escalation.js"
      );
      workflowExceptionEnsurer = makeEnsureStuckExceptionItem({
        db,
        queueRepo: queueRepoForWorkflow,
        resolveRoute: (name, version, cls, boundRig, instanceId) =>
          workflowRuntime!.resolveExceptionRouteFor(name, version, cls, boundRig, instanceId),
        humanFallbackSeat: resolveWorkflowHumanDestination,
        log: (line) => console.log(line),
      });
    }

    // Seed built-in starter workflow_specs into the cache. Idempotent
    // + workspace-surface-respecting — operator
    // overrides at workspace paths are preserved (skip-if-cached).
    // Errors are collected into the result for diagnostic logging but
    // do NOT block startup; a malformed bundled spec should not bring
    // the daemon down.
    const { loadStarterWorkflowSpecs, defaultBuiltinSpecsDir } = await import(
      "./domain/workflow/starter-spec-loader.js"
    );
    const builtinSpecsDir = defaultBuiltinSpecsDir();
    const starterResult = loadStarterWorkflowSpecs({
      cache: workflowRuntime.specCache,
      builtinDir: builtinSpecsDir,
    });
    // Surface the resolved path to the routes layer so
    // GET /api/workflow/specs can compute the per-row isBuiltIn flag.
    deps.workflowBuiltinSpecsDir = builtinSpecsDir;

    // Slice 11 (workflow-spec-folder-discovery) — expose the shared
    // WorkflowSpecCache + the resolved workspace workflows folder so
    // GET /api/specs/library can opportunistically discover operator-
    // dropped YAML on each list request. Folder path is
    // `<workspace.specs_root>/workflows`; SettingsStore resolves
    // workspaceSpecsRoot from env > config > workspace-default.
    deps.workflowSpecCache = workflowRuntime.specCache;

    // OPR.0.3.2.22 Bug 4 — one-time prune of cache rows whose source_path
    // lives in noise directories (.worktrees, node_modules, etc.). The
    // post-Bug-4 walkYamlFiles SKIP_DIRS guard prevents NEW rows from
    // those locations, but legacy rows from prior daemon versions (or
    // operators who hand-imported a spec via path-form before SKIP_DIRS
    // shipped) would persist without this prune. Cheap (single DELETE
    // with bounded LIKE patterns) and safe (matches only the same
    // directories the walker now refuses to enter).
    //
    // installRoot guard: shipped built-in workflow specs live at
    // `<pkg>/dist/builtins/workflow-specs/` in production. Without the
    // install-root preservation clause, the `%/dist/%` pattern would
    // delete them on every boot (then loadStarterWorkflowSpecs re-seeds
    // — wasteful at best, broken if the loader ever skips re-seeding).
    // Pass the resolved install root so rows under it are preserved.
    const { getOpenRigInstallRoot } = await import("./domain/cwd-resolution.js");
    workflowRuntime.specCache.pruneNoiseDirRows(getOpenRigInstallRoot());

    try {
      const settingsStore = new ContextPackSettingsStore();
      const cfg = settingsStore.resolveConfig();
      if (cfg.workspaceSpecsRoot) {
        deps.workflowsFolderDir = nodePath.join(cfg.workspaceSpecsRoot, "workflows");
      }
    } catch { /* settings unavailable — folder scan stays disabled */ }

    if (starterResult.errors.length > 0) {
      console.warn(
        `[starter-spec-loader] ${starterResult.errors.length} spec(s) failed to load:`,
        starterResult.errors,
      );
    }
  }

  // PL-005 Phase A: Mission Control / Queue Observability services.
  // Wired AFTER WorkflowRuntime so all PL-004 daemon-backed coordination
  // surfaces are available. Mission Control reads from queue/view/stream
  // surfaces and writes through the atomic 7-verb contract.
  if (deps.queueRepo && deps.viewProjector) {
    const mcActionLog = new MissionControlActionLog(db);
    const mcWriteContract = new MissionControlWriteContract({
      db,
      eventBus,
      queueRepo: deps.queueRepo,
      actionLog: mcActionLog,
    });
    const mcFleetCliCapability = new MissionControlFleetCliCapability({
      db,
      eventBus,
      rigRepo,
      // This projection observes the daemon registry and queue, not a CLI.
      // Leave CLI version/capabilities unknown until actually observed.
      probeRig: makeLocalCliCapabilityProbe(),
    });
    // V0.3.1 slice 05 kernel-rig-as-default — cascade the resolved
    // workspace.operator_seat_name setting into the mission-control
    // read layer so my-queue routes to the operator's configured seat
    // (default `operator-${USER}@kernel`) instead of the legacy
    // hardcoded constant. The setting reads OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME
    // env var first, then ~/.openrig/config.json, then the derived
    // default — same cascade as every other typed setting.
    const mcReadLayer = new MissionControlReadLayer({
      db,
      queueRepo: deps.queueRepo,
      viewProjector: deps.viewProjector,
      streamStore: deps.streamStore,
      fleetCliCapability: mcFleetCliCapability,
      defaultOperatorSession: String(new ContextPackSettingsStore().resolveOne("workspace.operator_seat_name").value),
    });
    deps.missionControlActionLog = mcActionLog;
    deps.missionControlWriteContract = mcWriteContract;
    deps.missionControlFleetCliCapability = mcFleetCliCapability;
    deps.missionControlReadLayer = mcReadLayer;

    // PL-005 Phase B: audit-history browse layer (read-only) +
    // notification dispatcher + bearer-token plumbing.
    const mcAuditBrowse = new MissionControlAuditBrowse(db);
    deps.missionControlAuditBrowse = mcAuditBrowse;

    // Bearer token from createDaemon options is propagated to the
    // routes constructor via deps so the auth middleware is mounted
    // at route mount time (not per-request).
    deps.missionControlBearerToken = opts?.bearerToken ?? null;

    deps.terminalBearerToken = terminalBearerToken;

    // Notification dispatcher: chosen mechanism via env config
    // (notificationAdapterFromEnv: OPENRIG_NOTIFICATIONS_MECHANISM and
    // OPENRIG_NOTIFICATIONS_TARGET).
    // OPENRIG_NOTIFICATIONS_INCLUDE_VERB_COMPLETION=1 to opt into the
    // verb-completion trigger (default off; only human-gate arrivals
    // trigger by default per planner brief).
    // No legacy alias for these env vars (new in Phase B).
    const missionControlBaseUrl =
      process.env.OPENRIG_MISSION_CONTROL_BASE_URL ??
      process.env.OPENRIG_URL ??
      process.env.RIGGED_URL;
    const includeVerbCompletion =
      process.env.OPENRIG_NOTIFICATIONS_INCLUDE_VERB_COMPLETION === "1";
    const adapter = notificationAdapterFromEnv();
    if (adapter) {
      if (adapter.disabled) {
        // Target URL failed validation; warning was logged and daemon starts with notifications disabled.
      } else {
        const dispatcher = new MissionControlNotificationDispatcher({
          db,
          eventBus,
          adapter,
          includeVerbCompletion,
          missionControlBaseUrl,
        });
        dispatcher.start();
        deps.missionControlNotificationDispatcher = dispatcher;
      }
    }
  }

  // Pickup projections and the stuck sweep share the late-bound controller and physical seat.
  const pickupCompaction = (session: string) => deps.compactionEnforcer?.pickupCompaction(physicalSessionName(db, session)) ?? null;

  // Slice Story View v0 — slice indexer + per-tab projector.
  //
  // User Settings v0 graduates `OPENRIG_SLICES_ROOT` env-var into the
  // typed `workspace.slices_root` setting (resolution chain: env >
  // config-file > default `<workspace.root>/missions`). Backward-compat:
  // operators with OPENRIG_SLICES_ROOT set continue to work because the
  // settings store reads env in the same resolution slot. Operators
  // setting via `rig config set workspace.slices_root <path>` or via the
  // System drawer Settings panel UI now flow through the indexer too —
  // closes the PRD § Scenario B requirement that wasn't wired in v0.
  //
  //   OPENRIG_SLICES_ROOT             legacy short env var (still honored
  //                                   if set; preferred route is settings)
  //   OPENRIG_WORKSPACE_SLICES_ROOT   typed-key env override
  //   workspace.slices_root           typed setting in ~/.openrig/config.json
  //   workspace.root                  cascade fallback (default ~/.openrig/workspace)
  //   OPENRIG_DOGFOOD_EVIDENCE_ROOT   legacy proof-packet relocation override
  //
  // When the resolved slicesRoot path doesn't exist on disk, the indexer
  // is still constructed but isReady() returns false — the routes return
  // a clear "slices_root_not_configured" 503 with a setup hint.
  {
    // Prefer the legacy short env var if explicitly set (existing
    // dogfood / test daemons rely on it). Otherwise fall back to the
    // settings-resolved path (env > file > default cascade inside
    // SettingsStore). The SettingsStore is constructed locally here
    // so the slices block doesn't depend on the User Settings v0 wiring
    // block ordering further below.
    const legacyEnvSlicesRoot = readOpenRigEnv("OPENRIG_SLICES_ROOT", "RIGGED_SLICES_ROOT") ?? "";
    let resolvedSlicesRoot = "";
    let resolvedWorkspaceRoot = "";
    let resolvedCatalogPath = "";
    try {
      const { SettingsStore: SettingsStoreCtor } = await import("./domain/user-settings/settings-store.js");
      const resolvedConfig = new SettingsStoreCtor().resolveConfig();
      if (!legacyEnvSlicesRoot) {
        resolvedSlicesRoot = resolvedConfig.workspaceSlicesRoot;
      }
      resolvedWorkspaceRoot = resolvedConfig.workspaceRoot;
      resolvedCatalogPath = resolvedConfig.workspaceCatalogPath;
    } catch {
      // SettingsStore unavailable — keep roots empty; routes return 503.
    }
    const slicesRoot = legacyEnvSlicesRoot || resolvedSlicesRoot;
    // `workspace.dogfood_evidence_root` was retired with the eager legacy
    // scaffold. Keep the existing proof-packet reader usable for old
    // workspaces and explicit legacy relocations without exposing a second
    // project-workspace setting.
    const resolvedDogfoodRoot = readOpenRigEnv("OPENRIG_DOGFOOD_EVIDENCE_ROOT")
      || (resolvedWorkspaceRoot ? nodePath.join(resolvedWorkspaceRoot, "dogfood-evidence") : "");
    const additionalSliceRoots = resolvedWorkspaceRoot
      ? [
          nodePath.join(resolvedWorkspaceRoot, "missions"),
          nodePath.join(resolvedWorkspaceRoot, "slices"),
        ].filter((root) => root !== slicesRoot)
      : [];
    // #3553 — terminal mission/slice views resolve through the same project catalog as the Projects view, which re-reads the catalog on every call. The roots are re-read through the getter whenever a scope index is built. A missing catalog degrades to today's configured roots; an unreadable catalog or catalogued project is named as unavailable, and the readable roots still serve.
    let catalogMissionsRoots: readonly string[] | (() => import("./domain/workspace/project-read.js").CatalogMissionsRoots) = [];
    if (resolvedCatalogPath) {
      try {
        const { catalogMissionsRoots: catalogRoots } = await import("./domain/workspace/project-read.js");
        const catalogPath = resolvedCatalogPath;
        catalogMissionsRoots = () => catalogRoots(catalogPath);
      } catch {
        catalogMissionsRoots = [];
      }
    }
    // S27 (OPR.0.5.6.27) — wire the execution view once the slices root is
    // resolved; the thunk re-reads nothing (path resolution stays startup's).
    viewProjectorInstance.setExecutionDeps({
      db,
      slicesRoot: () => slicesRoot || null,
      // S19's locked one-oracle contract: the ARBITRATED seat-keyed read every
      // surface (rig ps, node inventory, parked-query) consumes — never
      // sessions.status, never the parallel AgentActivityStore ingest.
      seatActivity: seatActivityService,
      pickupCompaction,
      // Not an activity source: the pickup rule's answered-wait reader, the one the queue's own reading uses.
      personWait: personWaitReader,
    });
    const { SliceIndexer } = await import("./domain/slices/slice-indexer.js");
    const { SliceDetailProjector } = await import("./domain/slices/slice-detail-projector.js");
    const sliceIndexer = new SliceIndexer({
      slicesRoot,
      additionalSliceRoots,
      catalogMissionsRoots,
      dogfoodEvidenceRoot: resolvedDogfoodRoot || null,
      db,
    });
    // Slice Story View v1: pass workflowRuntime.specCache so the
    // projector can resolve a bound workflow_instance's spec for
    // spec-graph + phase + current-step projection. When the workflow
    // runtime is not constructed (queueRepo absent — same condition
    // already guards the workflowRuntime block above), the projector
    // silently degrades to v0 behavior (workflowBinding=null,
    // specGraph=null, phaseDefinitions=null, currentStep=null).
    const sliceDetailProjector = new SliceDetailProjector({
      db,
      indexer: sliceIndexer,
      workflowSpecCache: workflowRuntime?.specCache,
    });
    deps.sliceIndexer = sliceIndexer;
    if (sliceIndexer.isReady()) {
      const { watchProofSources } = await import("./domain/proof/source-watch.js");
      deps.proofSourceWatch = await watchProofSources(sliceIndexer.slicesRoot, () => sliceIndexer.invalidate(), eventBus, () => {
        sliceIndexer.invalidate();
        eventBus.emit({ type: "scope.sources_changed", scope: sliceIndexer.slicesRoot });
      });
    }
    deps.sliceDetailProjector = sliceDetailProjector;
    // Living Notes Packet 2 (OPR.0.4.4.20): the composed-review gatherer.
    // Git lineage facts come from OPENRIG_REVIEW_GIT_REPO when set; else
    // lineage degrades honestly to unknown.
    const { ReviewGatherer } = await import("./domain/review/gather.js");
    deps.reviewGatherer = new ReviewGatherer({
      db,
      indexer: sliceIndexer,
      gitRepoPath: process.env["OPENRIG_REVIEW_GIT_REPO"] ?? null,
      // OPR.0.4.4.22 FR-2: the agent state glyph reads recorded hook
      // activity (honest-unknown when absent) - synchronous, never polls.
      activityStore: agentActivityStore,
      // NEEDS YOU and the AGENTS roster tell people from shared channels as the queue does.
      participants: {
        isPerson: (address) => queueRepoInstance.isPersonAddress(address),
        isSharedChannel: (address) => queueRepoInstance.isSharedChannel(address),
      },
    });
  }

  // OPR.0.4.6.02 C3 — the terminal-provider-ride service (ONE composer for
  // every view kind). Built here (post-hoc) so it can read the lazily-built
  // reviewGatherer for derived mission/slice views; if the gatherer never
  // built, those scopes honestly return not-found rather than throwing.
  {
    const { TerminalService } = await import("./domain/terminal/terminal-service.js");
    const { createHerdrProviders } = await import("./domain/terminal/herdr-sessions.js");
    const { CmuxProviderAdapter } = await import("./domain/terminal/cmux-provider-adapter.js");
    const { RexAdapter } = await import("./domain/terminal/rex-adapter.js");
    const { createRexCliTransport } = await import("./domain/terminal/rex-transport.js");
    const { RexAgentStatusRelay } = await import("./domain/terminal/rex-agent-status.js");
    const rexStatusRelay = new RexAgentStatusRelay({ clients: tmuxAdapter, resolve: currentSeatActivity });
    rexSeatActivity = (sessionName, current) => { void rexStatusRelay.activityChanged(sessionName, current); };
    deps.rexStatusRelay = rexStatusRelay;
    const { CmuxLayoutService } = await import("./domain/cmux-layout-service.js");
    const { TerminalViewsStore } = await import("./domain/terminal/terminal-views-store.js");
    const { createScopedTaskResolver } = await import("./domain/terminal/scope-task-terminal-view.js");
    const { readTaskTerminalView, resolveLocalTaskSeat } = await import("./domain/terminal/task-terminal-view.js");
    const { getSelfHostId } = await import("./domain/hosts/fanout-contract.js");
    const { getNodeInventory, getNodeInventoryForRigs } = await import("./domain/node-inventory.js");
    const { loadHostRegistry, resolveHost: resolveHostInRegistry } = await import(
      "./domain/hosts/hosts-registry-reader.js"
    );

    // NodeInventoryEntry → the composer's minimal LiveSeatRow (single-host
    // inventory: the canonical session name IS the tmux session; no host field).
    const toLiveSeatRow = (e: {
      canonicalSessionName: string | null;
      attachmentType?: "tmux" | "external_cli" | null;
      runtime?: string | null;
      rigName: string;
      logicalId: string;
    }) => ({
      canonicalSessionName: e.canonicalSessionName,
      attachmentType: e.attachmentType ?? null,
      runtime: e.runtime ?? null,
      tmuxSession: e.canonicalSessionName,
      rigName: e.rigName,
      logicalId: e.logicalId,
    });

    const { defaultProvider: herdrProvider, sessionProvider: herdrSessionProvider } = createHerdrProviders(process.env, async target => {
      // Read-only native input observation. Never persist the captured text.
      const session = target.attachArgv?.[4];
      if (!session) return "unknown";
      return inspectComposerInput(await tmuxAdapter.captureComposerSnapshot(session), target.runtime ?? null).state;
    });
    const cmuxProvider = new CmuxProviderAdapter({
      cmuxAdapter,
      // One gridded workspace per composed page — the same grid machinery as
      // the rig-scope /cmux/launch endpoint, never one window per seat.
      layoutService: new CmuxLayoutService(cmuxAdapter),
    });
    const providerMap: Record<string, import("./domain/terminal/terminal-provider.js").TerminalProvider> = {
      herdr: herdrProvider,
      cmux: cmuxProvider,
      rex: new RexAdapter({
        transport: createRexCliTransport(opts?.rexRun ? { run: opts.rexRun, binary: () => "rex" } : {}),
        tilesOpened: (seats) => rexStatusRelay.tilesOpened(seats),
        tileDir: nodePath.join(OPENRIG_HOME, "run", "rex-tiles"),
        exec: (file, args, timeoutMs) => execArgvCommand([file, ...args], timeoutMs === undefined ? undefined : { timeoutMs }),
      }),
    };

    // herdr-app: one provider per client (app home), created on first use. Viewers carry this instance's label, so a
    // second OpenRig daemon never claims them; one `hc events` watcher brings every client's layout in line when a
    // viewer ends outside OpenRig. Resolving a provider is passive (a status, a preview, the CLI's availability probe):
    // the viewers folder and the watcher start only for owned-view work, or below, for views a journal already records.
    const herdrAppDir = nodePath.join(OPENRIG_HOME, "private", "herdr-app");
    const { createHcRunner, hcEnv, resolveHerdrAppHome } = await import("./domain/terminal/herdr-app-transport.js");
    const herdrAppHcEnv = hcEnv();
    const herdrApp = await createHerdrAppProviders({
      herdrAppDir,
      daemonInstance: homeInstanceId(OPENRIG_HOME),
      hcEnv: herdrAppHcEnv,
      hc: createHcRunner({ env: herdrAppHcEnv }),
      defaultAppHome: () => resolveHerdrAppHome(process.env),
    });
    const resolveHerdrAppProvider = herdrApp.resolve;
    const stopHerdrApp = herdrApp.stop;

    const scopeTasks = deps.sliceIndexer ? createScopedTaskResolver(db, deps.sliceIndexer, address =>
      resolveLocalTaskSeat(db, address, getSelfHostId(), sessionRegistry.resolveAddress(address)?.nodeId),
      () => deps.proofSourceWatch?.observation().state === "watching") : null;
    deps.terminalService = new TerminalService({
      eventBus,
      resolveProvider: (name) => providerMap[name] ?? null,
      resolveSessionProvider: (name, session) => name === "herdr" ? herdrSessionProvider(session) : null,
      resolveHerdrAppProvider,
      stopHerdrApp,
      viewsStore: new TerminalViewsStore(),
      listRigSeatsBatch: (names) => {
        const rigs = rigRepo.listRigs();
        // Prefer stable IDs. Names remain a compatibility lookup for individual views.
        const selected = new Map(names.flatMap(name => {
          const rig = rigs.find(rig => rig.id === name) ?? rigs.find(rig => rig.name === name);
          return rig ? [[name, rig] as const] : [];
        }));
        const inventory = getNodeInventoryForRigs(db, new Set([...selected.values()].map(rig => rig.id)));
        return new Map([...selected].map(([name, rig]) => [name, (inventory.get(rig.id) ?? []).map(toLiveSeatRow)]));
      },
      listRigSeats: (rigArg) => {
        const rigs = rigRepo.listRigs();
        const rig = rigs.find((r) => r.id === rigArg) ?? rigs.find((r) => r.name === rigArg);
        if (!rig) return null;
        return getNodeInventory(db, rig.id).map(toLiveSeatRow);
      },
      listPodSeats: (rigArg, pod) => {
        const rigs = rigRepo.listRigs();
        const rig = rigs.find((r) => r.id === rigArg) ?? rigs.find((r) => r.name === rigArg);
        if (!rig) return null;
        const rows = getNodeInventory(db, rig.id)
          .filter((e) => e.podNamespace === pod)
          .map(toLiveSeatRow);
        // No node carries that pod namespace → an unknown pod (not an empty view).
        return rows.length > 0 ? rows : null;
      },
      resolveTaskView: (qitemId) => readTaskTerminalView(db, qitemId, (address) =>
        resolveLocalTaskSeat(db, address, getSelfHostId(), sessionRegistry.resolveAddress(address)?.nodeId)),
      resolveScopeView: view => scopeTasks?.resolve(view)
        ?? { code: "scope_unavailable", error: "The configured scope index is unavailable." },
      invalidateScopeView: () => scopeTasks?.invalidate(),
      listRigNames: () => rigRepo.listRigs().map((r) => r.name),
      listRigs: () => rigRepo.listRigs().map(({ id, name }) => ({ id, name })),
      resolveHost: (id) => {
        const res = loadHostRegistry();
        if (!res.ok) return null;
        const r = resolveHostInRegistry(res.registry, id);
        return r.ok ? r.host : null;
      },
      hasSession: (session) => tmuxAdapter.hasSession(session),
      // #707: local tiles run the tmux the daemon resolves, not whatever the provider's PATH finds.
      resolveLocalTmux: async () => (await probeRegistry.probeCli("tmux")).detectedPath,
      rigViewersDir: nodePath.join(OPENRIG_HOME, "private", "terminal-rig-viewers"),
    });
  }

  // UI Enhancement Pack v0:
  //   - file allowlist (item 3) from OPENRIG_FILES_ALLOWLIST
  //   - atomic write service (item 4) wired only when allowlist non-empty
  //   - progress scan-roots (item 1B) from OPENRIG_PROGRESS_SCAN_ROOTS
  //
  // Empty env → empty allowlist / no-roots indexer; routes return 503
  // with structured config hints so the UI can surface a setup message
  // instead of a generic error.
  {
    const { decodeAllowlist } = await import("./domain/files/path-safety.js");
    const { FileWriteService } = await import("./domain/files/file-write-service.js");
    const { ProgressIndexer, decodeProgressScanRoots } = await import("./domain/progress/progress-indexer.js");
    // User Settings v0 — UEP env-vars graduated to typed settings.
    // Resolution: env > settings file > empty. SettingsStore handles
    // the env > file > default precedence; we just decode the raw
    // string into structured roots.
    const { SettingsStore } = await import("./domain/user-settings/settings-store.js");
    const settingsStore = new SettingsStore();
    deps.settingsStore = settingsStore;
    const cfg = settingsStore.resolveConfig();

    // Preview Terminal v0 (PL-018) — per-session rate limiter for the
    // /preview route. 1-second window per (session, lines) cache key:
    // short enough that legitimate polling at the operator's refresh
    // interval (`ui.preview.refresh_interval_seconds`, default 3s) always
    // sees fresh content, but multiple pinned-pane requests for the same
    // seat within a single second collapse to one tmux capture.
    const { PreviewRateLimiter } = await import("./domain/preview/preview-rate-limiter.js");
    deps.previewRateLimiter = new PreviewRateLimiter(1000);
    const filesAllowlist = decodeAllowlist(cfg.filesAllowlistRaw);
    deps.filesAllowlist = filesAllowlist;
    deps.fileWriteService = filesAllowlist.length > 0
      ? new FileWriteService({
          allowlist: filesAllowlist,
          auditFilePath: nodePath.join(OPENRIG_HOME, "file-edit-audit.jsonl"),
        })
      : null;
    // The local Studio Files service: the roots it serves are saved and versioned through it. Unset: none.
    const studioFilesSocket = String(settingsStore.resolveOne("files.studio_socket").value ?? "").trim();
    if (studioFilesSocket) {
      const { StudioFilesClient } = await import("./domain/files/studio-files.js");
      deps.studioFiles = new StudioFilesClient(studioFilesSocket);
    } else deps.studioFiles = null;
    // Slice 28 Checkpoint C-3 — SkillLibraryDiscoveryService. sharedSkillsDir
    // resolves to the daemon's bundled `specs/agents/shared/skills/`
    // directory via import.meta.url (independent of operator allowlist
    // configuration; closes HG-5 on the founder-walk VM where the operator
    // allowlist doesn't include the daemon source tree). filesAllowlist
    // is also passed so workspace `.openrig/skills/` skills surface via
    // the same daemon endpoint.
    deps.skillLibraryDiscoveryService = new SkillLibraryDiscoveryService({
      sharedSkillsDir: nodePath.resolve(
        nodePath.dirname(fileURLToPath(new URL(import.meta.url))),
        "..",
        "specs",
        "agents",
        "shared",
        "skills",
      ),
      filesAllowlist,
    });
    deps.progressIndexer = new ProgressIndexer({ roots: decodeProgressScanRoots(cfg.progressScanRootsRaw) });

    // Operator Surface Reconciliation v0 — steering composer (item 1).
    // Reads typed workspace settings by default while preserving the
    // OPENRIG_STEERING_* env override family for non-canonical layouts.
    const { SteeringComposer, steeringOptsFromSettings } = await import("./domain/steering/steering-composer.js");
    deps.steeringComposer = new SteeringComposer(steeringOptsFromSettings({
      workspaceRoot: cfg.workspaceRoot,
      workspaceSteeringPath: cfg.workspaceSteeringPath,
    }));

    // Workflows in Spec Library + Activation Lens v0 — active lens
    // persistence under OPENRIG_HOME/active-workflow-lens.json. Same
    // file-backed pattern as UI Enhancement Pack v0's audit JSONL —
    // honors OPENRIG_HOME so isolated test/dogfood daemons keep their
    // own lens state instead of bleeding into the operator's host.
    const { ActiveLensStore } = await import("./domain/active-lens-store.js");
    deps.activeLensStore = new ActiveLensStore({
      filePath: nodePath.join(OPENRIG_HOME, "active-workflow-lens.json"),
    });
  }

  // OPR.0.5.6.1 — late-bound gateway dispatch for the delivery policies (the
  // gateway subsystem is constructed after the watchdog engine; the ref fills
  // at activation below, which is OUTSIDE the sessionTransport block — hence
  // function scope). Registry loads through the shipped loader.
  const lateGatewayDispatch: { fn?: (op: string, ref: string, payload: unknown, opts?: { decisionId?: string }) => { ok: boolean; error?: string } } = {};
  const { loadHumanRegistry: loadHumanRegistryForDelivery } = await import("./domain/gateway/human-registry.js");
  void loadHumanRegistryForDelivery; // consumed inside the sessionTransport block below

  // Attach before the sweep or ladder starts; both read the same current-occupant permission evidence.
  queueRepoInstance.attachPermissionPromptReader(makePermissionPromptReader({ db,
    getLatestHook: (sessionName, runtime) => agentActivityStore.getLatestForNode({ sessionName,
      order: runtime === "claude-code" ? "source" : "arrival" }),
    getPromptStart: (sessionName, generation) => agentActivityStore.findPermissionPromptStart({ sessionName, generation }),
    getCodexPermissionState: (nodeId, raisedAt) => seatActivityService.codexPermissionState(nodeId, raisedAt),
    getSeatState: nodeId => seatActivityService.getSeatState(nodeId),
  }));
  // The pickup rule's other side of that evidence: a prompt the person has since answered was their time, not the claim's.
  queueRepoInstance.attachPersonWaitReader(personWaitReader);
  const sessionTransport = deps.sessionTransport;
  let wakeRecovery: WakeRecovery = { start() {}, stop: async () => {} };
  if (sessionTransport) {
    queueRepoInstance.attachActivityReader((session) => {
      session = physicalSessionName(db, session);
      const node = db.prepare("SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1").get(session) as { node_id: string } | undefined;
      // A confirmed-missing session reads unknown, as in the node inventory: its last Stop
      // or pane sample can't stand for a seat that no longer exists.
      return node && !nodeExecutorConfirmedStopped(db, node.node_id) ? seatActivityService.getSeatState(node.node_id) : null;
    });
    queueRepoInstance.attachCompactionReader(pickupCompaction);
    // #3508's one usage-limit reader: the watchdog's parked-row wakes and every send's record use it alike.
    const readUsageLimitState = (session: string) => readWatchdogUsageLimitState({ db, activity: agentActivityStore,
      structuralActivity: name => seatStructuralActivityService.getStructuralActivity(name) }, session);
    sessionTransport.setUsageLimitObserver(readUsageLimitState);
    // #3395 (Piece 1): the seat pool job, armed only when the executor has both the comeback and the attempt-bound
    // compensating stop (seatPoolArming): then the policy goes to the engine below, the launch and the re-apply ensure one
    // job per model member, and daemon start reconciles them after the parked-owner jobs. With either missing, no
    // seat-pool job is registered, and the launch warning and the start log name the missing one. The policy hands each
    // evaluation to the executor, composed with the queue, the outbox's held messages, the delivery guard's custody,
    // the seats' activity and the rig's events, the drain's effects (the delivery guard's lifecycle lease, the
    // `auto-rehydrate` capture and the checked seat stop), the add: the model member as the export writes it, and the
    // member add of `rig add` (convergeOp over this daemon's instantiator), and the comeback: the snapshot selection for
    // a retained node and the restore orchestrator's launchSingleNode with that explicit snapshotId, this daemon's
    // runtime adapters and the filesystem, and the dispatch guard's runner; it runs only through the policy.
    const seatPoolSlots = new SeatPoolSlotsRepository(db);
    const seatPoolStops = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter });
    // The pool's reads, shared by the executor and the parked-owner consumer's dispatch window (#4502).
    const seatPoolReads: SeatPoolStateReads = {
      db,
      queue: seatPoolQueueEffects(queueRepoInstance),
      heldCount: (nodeId) => outboxHandlerInstance.heldCount(nodeId),
      confirmedStopped: (nodeId) => nodeExecutorConfirmedStopped(db, nodeId),
      seatState: (nodeId) => seatActivityService.getSeatState(nodeId),
      now: () => new Date(),
    };
    const seatPoolExecutor = makeSeatPoolExecutor({
      ...seatPoolReads,
      rigRepo,
      slots: seatPoolSlots,
      jobsRepo: watchdogJobsRepoInstance,
      custody: (nodeIds, fn) => deliveryGuard.custody(nodeIds, fn),
      drain: {
        lifecycle: (nodeIds, fn) => deliveryGuard.lifecycle(nodeIds, fn),
        // The refresh rig down runs before its snapshot, for the session the drain stops.
        refresh: async ({ rigId, sessionId }) => {
          await resumeMetadataRefresher.refresh(sessionRegistry.getLatestLiveSessions(rigId).filter((s) => s.sessionId === sessionId));
        },
        capture: (rigId) => ({ snapshotId: snapshotCapture.captureSnapshot(rigId, "auto-rehydrate").id }),
        stopSeat: async ({ seatRef, reason, expected, recheck }) => {
          // The pool's own stop: one that had no effect stays retryable, even on a session already exited or gone. It records
          // no stop before a first start, which is a person's choice: the pool's `drained` phase is its own hold.
          const stopped = await seatPoolStops.stopSeat({ seatRef, reason, operator: null, expected, ...(recheck ? { recheck } : {}), retryable: true,
            recordBeforeFirstStart: false });
          if (stopped.ok) return { ok: true, ...(stopped.alreadyDown ? { alreadyDown: true as const, ...(stopped.message ? { message: stopped.message } : {}) } : {}) };
          return { ok: false, code: stopped.code, message: stopped.message, ...(stopped.partialEffect ? { partialEffect: true } : {}) };
        },
      },
      add: {
        exportMember: (rigId, modelNodeId) => rigSpecExporter.exportedRawMemberFromNode(rigId, modelNodeId),
        converge: (rigId, op, rigRoot, opts) => convergeOp({ instantiator: podInstantiator }, rigId, op, rigRoot, opts),
        makeFolder: (folder) => { fs.mkdirSync(folder, { recursive: true }); },
      },
      comeback: {
        select: (rigId, nodeId, logicalId) => snapshotRepo.selectComebackSnapshot(rigId, nodeId, logicalId),
        launch: (rigId, logicalId, { snapshotId, onSessionLaunched }) => restoreOrchestrator.launchSingleNode(rigId, logicalId, {
          snapshotId,
          adapters: runtimeAdaptersMap,
          fsOps: { exists: (path: string) => fs.existsSync(path) },
          ...(onSessionLaunched ? { onSessionLaunched } : {}),
        }),
      },
      // #4061: the block's `dispatch_guard`, run as an argv with a short timeout, once per planned move.
      dispatchGuard: runSeatPoolDispatchGuard,
    });
    waitForPoolAfterDown = async rigId => {
      if (readSeatPoolHold(db, rigId).stoppedSeq !== null) await seatPoolExecutor.idle(rigId);
    };
    const seatPoolPolicy = makeSeatPoolPolicy({ cycle: (job) => seatPoolExecutor.cycle(job) });
    const seatPoolArmed = seatPoolArming(seatPoolExecutor);
    const seatPoolRegistration = { db, rigRepo, jobsRepo: watchdogJobsRepoInstance, warn: (message: string) => console.warn(message) };
    lateSeatPoolArm.fn = (nodeId) => armSeatPoolOnLaunch(seatPoolRegistration, nodeId, seatPoolArmed);
    const resolveWatchdogTargetGeneration = (sessionName: string) => {
      return resolveAddressedOccupantGeneration(db, sessionRegistry, sessionName);
    };
    const watchdogPolicyEngine = new WatchdogPolicyEngine({
      deliveryDeferred: (jobId, session) => queueRepoInstance.deliveryDrains.holds(session, jobId),
      jobsRepo: watchdogJobsRepoInstance,
      historyLog: watchdogHistoryLogInstance,
      eventBus,
      deliver: recordWatchdogWakes(makeWatchdogDeliver({
        sessionTransport,
        outbox: outboxHandlerInstance,
        wakeStandby: (destination, owed) => seatColdStarter.wakeStandby(destination, owed),
        wakeReceiverFor: (destination) => queueRepoInstance.wakeReceiverFor(destination),
        readUsageLimitState,
        isTerminalSeat: (sessionName) => isBoundTerminalSeat(db, sessionName),
        hasPendingPostCompactStage: (sessionName) => deps.compactionEnforcer?.hasPendingPostCompactStage(sessionName) ?? false,
        createContinuityAction: (action) => createContinuityCutoverBaton(action, queueRepoInstance).then(() => {}),
        // #3076: at a queue-only seat a reminder is a note on its parked row or on the job's unclaimed cold row, or one
        // cold row in the seat's queue with no nudge; never typed.
        isQueueOnlySeat: isQueueOnlyGuardSeat,
        ...watchdogQueueWriters(queueRepoInstance),
        resolveParkedRows: ({ jobId, targetSession }) => queueRepoInstance.parkedRowsOwnedBy(jobId, targetSession),
        isParkWakeJob: (jobId) => queueRepoInstance.isParkWakeJob(jobId),
        // A target on another installation (member@rig@host, not this host): the reminder becomes a row on that host.
        remoteSeatOf: (target) => remoteSeatOfTarget(target, (hostId) => resolvesToLocalHost(hostId)),
        // This daemon's own queue create with the host named, as `rig queue create --host` sends it (push, or staged for a
        // host that pulls), from OpenRig's own sender, so the receiving host wakes the seat with an OpenRig notice.
        queueReminderOnHost: async (row) => {
          if (!selfApp) return { status: 503, body: { error: "daemon_starting", message: "this daemon's routes aren't up yet" } };
          const res = await selfApp.request("/api/queue/create", { method: "POST",
            headers: { "content-type": "application/json", [SENDER_IDENTITY_HEADER]: OPENRIG_SENDER }, body: JSON.stringify(row) });
          let body: unknown = null;
          try { body = await res.json(); } catch { /* not JSON: said by the status */ }
          return { status: res.status, body };
        },
        notificationCurrent: jobId => !queueRepoInstance.watchdogReminderSuperseded(jobId),
        resolveSharedParkReminder: jobId => queueRepoInstance.resolveSharedParkReminder(jobId),
      }), wakeGate),
      // (i-c) fire-time target-generation gate: resolve the target's LIVE occupant-generation (P12
      // occupant_tenures) so a generation-bound wake is refused once the target has handed over.
      // UNKNOWN (null) fails open → deliver. A drop of this line disables the gate silently (gen-bound
      // wakes would fire at the successor) — pinned in watchdog-target-gen-wiring.test.ts. Read by the
      // seat the name addresses, not the newest row with that name: an archived generation of the same
      // seat can hold a newer one, and a context watchdog would then read that node's telemetry. An external-CLI seat
      // addressed by its external session name, which the guard's address rules don't match, reads its own.
      resolveTargetGeneration: resolveWatchdogTargetGeneration,
      resolveLastRecordedTargetGeneration: sessionName => resolveAddressedLastRecordedGeneration(db, sessionName),
      targetNameCarried: (s) => watchdogTargetNameCarried(db, sessionRegistry, s),
      // Issue #1180 — sampled context use for token/percent context watchdogs,
      // generation-guarded against a predecessor's frozen telemetry.
      resolveContextUsage: (s, occupantGeneration) =>
        watchdogJobsRepoInstance.findContextUsageForSession(s, occupantGeneration),
      // Issue #4219 — count and floor context watchdogs read the cached compaction reader, not a sample.
      resolveCompactionReading: (s) => watchdogJobsRepoInstance.findCompactionConditionForSession(s),
      resolvePreDeliveryTerminalReason: ({ jobId }) =>
        queueRepoInstance.resolveWatchdogPreDeliveryTerminalReason(jobId),
      fireWithoutDelivery: ({ jobId }) => queueRepoInstance.fireUsageLimitTimerWithoutDelivery(jobId),
      resolveQueueWait: (input) => queueRepoInstance.evaluateWaitReminder(input),
      onWakeAttempt: ({ jobId, deliveryStatus, retryAt, queuedQitemId, targetSession }) => {
        queueRepoInstance.recordWatchdogWakeAttempt(jobId, deliveryStatus, retryAt, { queuedQitemId, targetSession });
      },
      // A scheduled duty's missed occurrence, after its wake's accounting commits: its person's one notice opens, settles or
      // is noted (watchdog-missed-duty.ts).
      onMissedDuty: (input) => {
        void recordMissedDuty(queueRepoInstance, input)
          .catch((error) => console.error(`[watchdog] missed-duty notice for ${input.jobId} not recorded: ${(error as Error).message}`));
      },
      // Due parked-row reminders for one seat in one scheduler pass go as one message.
      resolveDigestEntry: ({ jobId, message }) => queueRepoInstance.parkReminderDigestEntry(jobId, message),
      // PL-004 Phase D: register workflow-keepalive policy alongside
      // Phase C's three built-in policies. workflow-keepalive reads
      // SQLite workflow_instances directly via the new Phase D tables
      // (audit row 18: SQLite-source-only, no markdown read).
      // OPR.0.4.3.16: register idle-gate-qitem — joins pending gate:*
      // qitems (queue_items) with the shared arbitrated activity verdict
      // rendered by public surfaces
      // into one bounded wake. Wakes/flags only; cooldown via engine throttle.
      additionalPolicies: [
        makeWorkflowKeepalivePolicy({
          db,
          isFenced: id => !!queueRepoInstance.transferFence(id),
          // OPR.0.4.6.WF5 FR-2 class (b): detection-time exception items,
          // dedup by occurrence; dial resolved via the runtime's cached
          // spec (registered-human selection inside the helper).
          ensureStuckExceptionItem: workflowExceptionEnsurer,
          reconcileStuckExceptions: (id) => workflowRuntime?.reconcileStuckExceptions(id) ?? 0,
        }),
        makeIdleGateQitemPolicy({ db, seatActivity: seatActivityService, isQueueOnlySeat: isQueueOnlyGuardSeat, isFenced: id => !!queueRepoInstance.transferFence(id) }),
        // OPR.0.5.6.24 F-14: the parked-owner consumer — the WHOLE shipped
        // parked diagnosis (diagnoseRigParked over the arbitrated oracle +
        // destination-scoped obligations + wake status; the same derivation
        // `rig parked` serves) consumed by one rig-level supervisor job.
        // Attempt notes preserve prompt-refusal recovery; neither notes nor history suppress current reminders.
        // 0.8.7 slice 05: a seat's lead hears once per sustained episode that the seat sits idle with no work. Registered per
        // seat or per rig (`idle-lead-notice@<rig>`), off otherwise. It reads the same seat diagnosis the consumer below
        // does, with the same inputs, and tells the lead on this host or another through the queue's own create.
        makeIdleLeadNoticePolicy(idleLeadNoticeDeps(db, queueRepoInstance, {
          diagnosis: {
            getSeatState: (seatNodeId: string) => nodeExecutorConfirmedStopped(db, seatNodeId) ? null : seatActivityService.getSeatState(seatNodeId),
            listOpenObligations: (destinationSession: string, limit: number) => ({
              rows: queueRepoInstance.listOpenObligations(destinationSession, limit),
              limit,
            }),
            getParkWake: (qitemId: string) => queueRepoInstance.getParkWakeStatus(qitemId),
            servedByOwnReminder: (qitemId: string) => queueRepoInstance.parkWakeServedByOwnReminder(qitemId),
          },
          // This daemon's own queue create with the host named, as `rig queue create --host` sends it, from OpenRig's own sender.
          createOnHost: async (body) => {
            if (!selfApp) return { status: 503, body: { error: "daemon_starting", message: "this daemon's routes aren't up yet" } };
            const res = await selfApp.request("/api/queue/create", { method: "POST",
              headers: { "content-type": "application/json", [SENDER_IDENTITY_HEADER]: OPENRIG_SENDER }, body: JSON.stringify(body) });
            let answer: unknown = null;
            try { answer = await res.json(); } catch { /* not JSON: said by the status */ }
            return { status: res.status, body: answer };
          },
          selfHostId: () => getSelfHostIdNow(),
          // The same two checks the parked-owner consumer makes: a seat waiting on sign-in or a compaction isn't idle.
          seatSignedOut: (sessionName) => seatSignedOut(agentActivityStore, sessionName),
          compactionPending: (sessionName) => deps.compactionEnforcer?.hasPendingPostCompactStage(sessionName) ?? false,
        })),
        (() => {
          const parkedOwnerDeps = {
            getSeatState: (seatNodeId: string) => nodeExecutorConfirmedStopped(db, seatNodeId) ? null : seatActivityService.getSeatState(seatNodeId),
            listOpenObligations: (destinationSession: string, limit: number) => ({
              rows: queueRepoInstance.listOpenObligations(destinationSession, limit),
              limit,
            }),
            getParkWake: (qitemId: string) => queueRepoInstance.getParkWakeStatus(qitemId),
            servedByOwnReminder: (qitemId: string) => queueRepoInstance.parkWakeServedByOwnReminder(qitemId),
          };
          return makeParkedOwnerConsumerPolicy({
          diagnoseRig: (rigName) => {
            const seats = db
              .prepare(
                `SELECT n.id AS node_id, s.session_name AS session_name
                   FROM nodes n
                   JOIN rigs r ON r.id = n.rig_id
                   JOIN sessions s ON s.node_id = n.id
                    AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
                  WHERE s.status = 'running' AND s.session_name IS NOT NULL AND r.name = ?`,
              )
              .all(rigName) as Array<{ node_id: string; session_name: string }>;
            return diagnoseRigParked(
              parkedOwnerDeps,
              seats.map((s) => ({ seatNodeId: s.node_id, sessionName: s.session_name })),
            ) as never;
          },
          diagnoseSeat: (seat) => diagnoseSeatParked(parkedOwnerDeps, seat) as never,
          history: {
            listForJob: (jobId, limit) => watchdogHistoryLogInstance.listForJob(jobId, limit),
            countForJob: (jobId) => watchdogHistoryLogInstance.countForJob(jobId),
            latestAcceptedSendTo: (jobId, targetSession, occupantGeneration, opts) =>
              watchdogHistoryLogInstance.latestAcceptedSendTo(jobId, targetSession, occupantGeneration, opts),
            refusedAttemptSince: (jobId, targetSession, afterHistoryId, occupantGeneration) =>
              watchdogHistoryLogInstance.refusedAttemptSince(jobId, targetSession, afterHistoryId, occupantGeneration),
          },
          // Best-effort attempt reporting; actual prompt and failure recovery still use the existing ladder.
          rows: {
            recoveryOwnsWake: (qitemId) => queueRecoveryOwnsWake(db, queueRepoInstance.getById(qitemId, { waiting: false })),
            // The recheck asks this for every open row of a parked seat (hundreds, for a seat holding many) in
            // one synchronous pass: from a few rows up they share one recovery index, and the custody read takes each
            // row without its waiting view (it reads only the row's own state, claim, handoff and wake fields). Per row,
            // outside the index, the pass held the loop 5-6 s for a seat with 233 open rows. Preferred over the per-row read.
            // With each owned row's owner, so the skip names it without another read.
            recoveryOwnersAmong: (qitemIds) =>
              queueRecoveryOwnersAmong(db, qitemIds, (qitemId) => queueRepoInstance.getById(qitemId, { waiting: false })),
            // #4502: a row an armed seat pool is about to move is the pool's while inside its dispatch window, or while the
            // pool has a live agent within max and owns the row by its tag, for a bounded time past the window and not again
            // once the last reminder named it (seatPoolOwnedRows). An unarmed pool's job moves nothing, so it has neither.
            ...(seatPoolArmed.armed
              ? { inPoolDispatchWindow: (sessionName: string, qitemIds: string[], lastReminder: () => SeatReminder | null) =>
                readSeatPoolDispatchWindow({ ...seatPoolReads, rigRepo, slots: seatPoolSlots, jobsRepo: watchdogJobsRepoInstance },
                  sessionName, qitemIds, lastReminder) }
              : {}),
            listTransitions: (qitemId: string) =>
              queueRepoInstance
                .listTransitions(qitemId)
                .map((t) => ({ ts: t.ts, transitionNote: t.transitionNote ?? null, actorSession: t.actorSession, state: t.state, transitionId: t.transitionId })),
            appendNote: (qitemId: string, note: string) => {
              const row = queueRepoInstance.getById(qitemId, { waiting: false });
              if (!row || !isBlockerLive(row.state)) return { ok: false };
              queueRepoInstance.update({
                qitemId,
                actorSession: "watchdog@system",
                transitionNote: note,
              });
              return { ok: true };
            },
            appendNotes: (qitemId: string, notes: string[]) =>
              queueRepoInstance.appendNotesIfLive(qitemId, "watchdog@system", notes),
            recordNudgeResult: (qitemId: string, result: string) =>
              queueRepoInstance.recordNudgeAttempt(qitemId, result),
            listOpenIds: (destinationSession: string) =>
              queueRepoInstance.listOpenObligations(destinationSession, 500).map((r) => r.qitemId),
            readDependencyWait: (qitemId: string) =>
              queueRepoInstance.dependencyWaitView(qitemId),
          },
          isTerminalSeat: (sessionName) => isBoundTerminalSeat(db, sessionName),
          isQueueOnlySeat: isQueueOnlyGuardSeat,
          terminalServerUnreachable: (sessionName) => queueRepoInstance.deliveryDrains.heldByTerminalServer(sessionName),
          retentionState: (sessionName) => {
            const target = resolveGuardTarget(db, sessionName);
            if (!target) return null;
            const guard = deliveryGuard.configuration(target.nodeId);
            return JSON.stringify([target.nodeId, guard.desired.revision, guard.effective.revision, outboxHandlerInstance.retentionUsage(target.nodeId)]);
          },
          occupantGeneration: resolveWatchdogTargetGeneration,
          // The enforcer is constructed below; read its shared instance at evaluation time.
          hasPendingPostCompactStage: (sessionName) => deps.compactionEnforcer?.hasPendingPostCompactStage(sessionName) ?? false,
          // A seat signed out of its provider gets no reminder until it signs in.
          seatSignedOut: (sessionName) => seatSignedOut(agentActivityStore, sessionName),
          escalateUnclaimed: (input) => escalateUnclaimedReminder(db, queueRepoInstance, input),
        });
        })(),
        // OPR.0.5.6.1 AM-F1 — the delivery engine's two timing legs on THIS
        // substrate. The gateway dispatch binds late (the subsystem is built
        // after this engine): the ref below is populated at gateway activation.
        (await import("./domain/policies/delivery-deferral.js")).makeDeliveryDeferralPolicy({
          jobsRepo: watchdogJobsRepoInstance,
          queueRepo: queueRepoInstance,
          deliverInterrupt: async (qitemId: string, notificationKey: string, opts?: { permissionAlertDelay?: { person: string } }) => {
            const dispatch = lateGatewayDispatch.fn;
            const row = queueRepoInstance.getById(qitemId);
            if (!dispatch || !row) return { ok: false };
            // R2/R1 B-1+B-3: the ADVERTISED op, the shared payload builder, and
            // the EPISODE key riding through to the Slice 14 receipt.
            const { buildDeferralFirePayload } = await import("./domain/gateway/operator-delivery-engine.js");
            const { OUTBOUND_OP } = await import("./domain/gateway/slack/outbound-driver.js");
            const payload = buildDeferralFirePayload(row, notificationKey, opts);
            // v3: durable episode-stable identity — replay and re-dispatch converge.
            const res = dispatch(OUTBOUND_OP, String(payload["destinationSession"] ?? ""), payload, { decisionId: `deferral:${notificationKey}` });
            return { ok: res.ok };
          },
          // #5234: a person's permission-alert delay posts nothing when the ladder's record shows the prompt answered. A
          // seat that reads clear at the delay's end waits up to one wake-retry interval (the ladder's pass) for that record.
          permissionAlertState: (check) => permissionAlertDelayState(queueRepoInstance, check, (resolveWakeRetryIntervalSeconds() + 60) * 1000),
        }),
        (await import("./domain/policies/delivery-digest-flush.js")).makeDeliveryDigestFlushPolicy({
          queueRepo: queueRepoInstance,
          registry: { loadHumanRegistry: (home: string) => loadHumanRegistryForDelivery(home) },
          home: OPENRIG_HOME,
          // v3: the digest posts THROUGH THE GATEWAY on its stable decision id —
          // one transport, one redrive/reconcile machinery, receipts after truth.
          dispatch: (op: string, ref: string, payload: unknown, opts?: { decisionId?: string }) => {
            const fn = lateGatewayDispatch.fn;
            if (!fn) return { ok: false, error: "gateway not yet active" };
            return fn(op, ref, payload, opts);
          },
        }),
        // Quiet hours: one release job per quiet window posts what was held, once quiet is off, through the same gateway.
        (await import("./domain/policies/quiet-release.js")).makeQuietReleasePolicy({
          queueRepo: queueRepoInstance,
          jobsRepo: watchdogJobsRepoInstance,
          registry: { loadHumanRegistry: (home: string) => loadHumanRegistryForDelivery(home) },
          home: OPENRIG_HOME,
          dispatch: (op: string, ref: string, payload: unknown, opts?: { decisionId?: string }) => {
            const fn = lateGatewayDispatch.fn;
            if (!fn) return { ok: false, error: "gateway not yet active" };
            return fn(op, ref, payload, opts);
          },
        }),
        // A person's mode ends at the scheduled end they chose, on the same clock.
        (await import("./domain/policies/mode-scheduled-end.js")).makeModeScheduledEndPolicy({
          db,
          queueRepo: queueRepoInstance,
          jobsRepo: watchdogJobsRepoInstance,
          home: OPENRIG_HOME,
        }),
        ...(seatPoolArmed.armed ? [seatPoolPolicy] : []),
      ],
    });
    queueRepoInstance.startWaitReminders();
    const retryMissedDutyNotices = missedDutyNoticeRetry(queueRepoInstance, { everyMs: resolveWakeRetryIntervalSeconds() * 1000,
      onError: (jobId, error) => console.error(`[watchdog] missed-duty notice for ${jobId} not recorded: ${(error as Error).message}`) });
    const watchdogScheduler = new WatchdogScheduler({
      jobsRepo: watchdogJobsRepoInstance,
      policyEngine: watchdogPolicyEngine,
      // A missed duty's report that no notice recorded (a failed write, a stop before its report, no one to tell yet) is
      // offered again at the first tick and then every wake retry interval (watchdog-missed-duty.ts).
      beforeTick: () => {
        queueRepoInstance.reconcileWaitReminders();
        void retryMissedDutyNotices()?.catch((error) => console.error(`[watchdog] missed-duty notices not retried: ${(error as Error).message}`));
      },
      // #5132: a pause whose --until has come is lifted by the scheduler's pass; say so for anyone watching.
      onPauseEnded: (job) => eventBus.emit({ type: "watchdog.job_resumed", jobId: job.jobId, trigger: "until",
        nextDueAt: projectedNextFire(job, Date.now()).nextDueAt }),
    });
    deps.watchdogPolicyEngine = watchdogPolicyEngine;
    deps.watchdogScheduler = watchdogScheduler;
    deps.seatReaper = new SeatReaperService({
      db, eventBus, activity: seatActivityService, guard: tmuxAdapter.deliveryGuard,
      postCompactStagePending: (sessionName) => deps.compactionEnforcer?.hasPendingPostCompactStage(sessionName) ?? false,
      // On demand: the seat's saved launch recipe says so (member, else pod), as it says cold_start.
      // Work that arrived while a stop was under way is woken again once it's done, which resumes the seat.
      rewakeAfterStop: (sessionName) => queueRepoInstance.rewakeAfterStandbyStop(sessionName),
      onDemand: (nodeId) => readSeatOnDemand(db, nodeId,
        (db.prepare("SELECT logical_id FROM nodes WHERE id = ?").get(nodeId) as { logical_id: string } | undefined)?.logical_id),
      lifecycle: new SeatLifecycleService({ db, eventBus, rigRepo, sessionRegistry, tmuxAdapter }),
      capture: seat => deriveResumeToken({ runtime: seat.runtime, sessionName: seat.canonicalSessionName ?? "", nodeId: seat.nodeId }, {
        contextUsageStore, claudeProcessStartedAt, resumeTokenCapturer: resumeMetadataRefresher,
        piRunnerStateStore: piAdapter, ompRunnerStateStore: ompAdapter,
        ompTuiStateStore: { readSessionFile: session => ompTuiAdapter.readLiveSessionFile(session) },
      }),
    });
    // The outbound network connector: a pass per active `rig network` binding. With none, it makes no network call.
    {
      const { NetworkConnectorService } = await import("./domain/network/network-connector.js");
      const { NetworkBindingStore } = await import("./domain/network/network-bindings.js");
      const { NetworkInstallationStore } = await import("./domain/network/network-installations.js");
      const { noteEndedBindingRequests } = await import("./domain/network/network-requests.js");
      const { getSelfHostId: selfHostId } = await import("./domain/hosts/fanout-contract.js");
      const { thisMachineName } = await import("./domain/hosts/machine-name.js");
      const pollSeconds = Number(process.env.OPENRIG_NETWORK_POLL_SECONDS);
      const log = (line: string) => console.log(`[network] ${line}`);
      deps.networkConnector = new NetworkConnectorService({
        db: queueRepoInstance.db,
        queueRepo: queueRepoInstance,
        bindings: new NetworkBindingStore(queueRepoInstance.db, OPENRIG_HOME),
        home: OPENRIG_HOME,
        // Each enrollment's identities go to the account again at start, with this machine's name as their label.
        installations: new NetworkInstallationStore(queueRepoInstance.db, OPENRIG_HOME, { selfHostId, log,
          onBindingEnded: (ended) => noteEndedBindingRequests({ db: queueRepoInstance.db, queueRepo: queueRepoInstance }, ended, log),
          machineName: () => thisMachineName({ setting: () => new ContextPackSettingsStore().resolveOne("host.name"), rigNames: () => rigRepo.listUnarchivedRigNames() }) }),
        // The shared roots an answer's file is read from, as Slack reads a row's evidence.
        filesAllowlist: () => deps.filesAllowlist ?? [],
        log,
      }, Number.isFinite(pollSeconds) && pollSeconds >= 5 ? { intervalMs: pollSeconds * 1000 } : {});
    }

    // OPR.0.5.6.24 F-14 — ONE parked-owner supervisor job per rig (mini-req 1):
    // ensured idempotently on the (policy, target_session) tuple; the anchor is
    // `parked-owner-consumer@<rigName>` (member@rig shape, policy name as the
    // member slug). activeWakeIntervalSeconds stays NULL so the engine never
    // throttles one seat's wake because another fired. Only recorded success to
    // the same known occupant with unchanged rows suppresses a repeat; failed,
    // unknown or unrecorded attempts remain eligible. Prompt recovery stays with the ladder. Rigs created after startup are BORN ARMED:
    // rigRepo.onRigCreated (wired below) runs the same ensure in the creation
    // act itself (the birth-property ruling) — no restart wait, no watcher.
    {
      const parkedOwnerJob = (rigName: string) => {
        const anchor = makeRigAnchor(rigName);
        // The ensure rewrites the spec: an operator's owner_min_interval_s in the current job's spec is carried over.
        let priorSpecYaml: string | null = null;
        try {
          priorSpecYaml = watchdogJobsRepoInstance.listExactTuple(PARKED_OWNER_POLICY_NAME, anchor, null)
            .filter((job) => job.state === "active" || job.state === "stopped").at(-1)?.specYaml ?? null;
        } catch { /* an unreadable prior job keeps the default spec */ }
        return {
          policy: PARKED_OWNER_POLICY_NAME,
          targetSession: anchor,
          registeredBySession: "daemon@kernel",
          intervalSeconds: 120,
          activeWakeIntervalSeconds: null,
          scanIntervalSeconds: null,
          specYaml: parkedOwnerSpecYaml(rigName, priorSpecYaml),
        };
      };
      // #3634: a name is armed while it has an unarchived row or a running seat (the seats diagnoseRig reads, so a rig
      // archived with --force keeps its live seats watched). A name with neither has nothing the job can wake.
      const runningSeatNames = (rigName?: string) => (db.prepare(
        `SELECT DISTINCT r.name AS name FROM nodes n
           JOIN rigs r ON r.id = n.rig_id
           JOIN sessions s ON s.node_id = n.id
            AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
          WHERE s.status = 'running' AND s.session_name IS NOT NULL${rigName === undefined ? "" : " AND r.name = ?"}`,
      ).all(...(rigName === undefined ? [] : [rigName])) as Array<{ name: string }>).map((row) => row.name);
      const isWatched = (rigName: string) =>
        rigRepo.findUnarchivedRigsByName(rigName).length > 0 || runningSeatNames(rigName).length > 0;
      // Archive and delete retire the job with one of these reasons; arming a name first puts that same job back
      // (same id and history), so re-creation under the same name and a rolled-back replacement keep it. The ensure
      // then refreshes it, or registers one when there was nothing to put back.
      const RETIRED_REASONS = ["rig archived", "rig deleted"] as const;
      const warn = (message: string) => console.warn(message);
      // Startup, unarchive and a running seat are nonfatal, as their ensure is: a failed put-back warns and the
      // ensure still runs. Creation stays strict and lets the error through.
      const arm = (
        rigName: string,
        ensure: (job: ReturnType<typeof parkedOwnerJob>) => unknown,
        strict = false,
      ) => {
        try {
          watchdogJobsRepoInstance.reviveRetired(PARKED_OWNER_POLICY_NAME, makeRigAnchor(rigName), RETIRED_REASONS);
        } catch (error) {
          if (strict) throw error;
          warn(
            `[watchdog] could not put back ${PARKED_OWNER_POLICY_NAME}/${makeRigAnchor(rigName)} and continued: ` +
            `${error instanceof Error ? error.message : String(error)}`,
          );
        }
        ensure(parkedOwnerJob(rigName));
      };
      const watchedNames = new Set([...rigRepo.listUnarchivedRigNames(), ...runningSeatNames()]);
      // Older daemons left supervisor jobs armed when a rig went away. Retire only active, daemon-owned anchors
      // outside the same watched set used for startup arming. Keep their history so normal arming can revive them.
      try {
        for (const job of watchdogJobsRepoInstance.listActive()) {
          if (job.policy !== PARKED_OWNER_POLICY_NAME || job.registeredBySession !== "daemon@kernel" ||
              job.targetGeneration !== null) continue;
          const name = rigFromAnchor(job.targetSession);
          if (!name || makeRigAnchor(name) !== job.targetSession || watchedNames.has(name)) continue;
          try {
            const reason = rigRepo.findRigsByName(name).length ? "rig archived" : "rig deleted";
            watchdogJobsRepoInstance.markTerminal(job.jobId, reason);
          } catch (error) {
            warn(`[watchdog] could not retire stale parked-owner job ${job.jobId}: ${String(error)}`);
          }
        }
      } catch (error) {
        warn(`[watchdog] could not read active jobs for parked-owner cleanup: ${String(error)}`);
      }
      // #3437: one rig's bad watchdog rows warn and never stop the daemon from starting.
      for (const name of [...watchedNames].sort()) {
        arm(name, (job) => watchdogJobsRepoInstance.ensureAutoRegistrationAtStartup(job, warn));
      }
      // R2 repair — born-armed (advisor-ruled): a rig created after startup gets
      // its supervisor job in the same act that creates it, never at the next
      // daemon restart.
      rigRepo.onRigCreated = (rig) => {
        arm(rig.name, (job) => watchdogJobsRepoInstance.ensureAutoRegistrationResolvingDuplicates(job, warn), true);
      };
      // #3634: archive and delete retire the active job in the same act (hooks on RigRepository, so the routes, the
      // instantiator, teardown and the lifecycle service all reach it), once the name has no unarchived row and no
      // running seat. A stopped job stays stopped. Unarchive re-arms; a bad watchdog row warns and never blocks it.
      const retireWhenUnwatched = (rigName: string, reason: (typeof RETIRED_REASONS)[number]) => {
        if (isWatched(rigName)) return;
        for (const job of watchdogJobsRepoInstance.listExactTuple(PARKED_OWNER_POLICY_NAME, makeRigAnchor(rigName), null)) {
          if (job.state === "active") watchdogJobsRepoInstance.markTerminal(job.jobId, reason);
        }
      };
      // #4398: declared watchdogs follow their own rig on the same hooks (declared-watchdogs.ts).
      rigRepo.onRigArchived = (rig) => {
        retireWhenUnwatched(rig.name, "rig archived");
        declaredWatchdogs.retireForRig(rig.id, "rig archived");
      };
      rigRepo.onRigDeleted = (rig) => {
        retireWhenUnwatched(rig.name, "rig deleted");
        declaredWatchdogs.retireForRig(rig.id, "rig deleted");
      };
      rigRepo.onNodeDeleted = (node) => {
        declaredWatchdogs.retireForMember(node.rigId, node.logicalId);
      };
      rigRepo.onRigUnarchived = (rig) => {
        arm(rig.name, (job) => watchdogJobsRepoInstance.ensureAutoRegistrationAtStartup(job, warn));
      };
      // A seat runs (restore, launch or claim, with or without unarchive): its name is watched, so it is armed as at
      // startup when it has no active or stopped job. A job archive or delete retired comes back (same id); a name with
      // none gets one, also an unarchived name whose job was never registered (a rig created without the hook, or an
      // ensure that only warned). A name with an active or stopped job is left untouched: the hook does not even call
      // the ensure, so a seat transition writes nothing.
      // A late identity binds a kept context credential. The delivery has to be judged first: the launch shell's
      // acknowledgement is the only positive evidence that the credential reached the runner, and one that never
      // arrived cannot be bound to a seat that cannot report.
      sessionRegistry.judgeContextGrantDelivery = (nodeId, session) =>
        // Resolves either way: a judgment that fails is unreadable, same as an unresolvable session or an
        // unreachable tmux - "unknown", not a silent void that would let reconciliation treat it as settled.
        judgeContextGrantDelivery(db, tmuxAdapter, nodeId, session).then((result) => result, () => "unknown" as const);
      sessionRegistry.onSessionRunning = (nodeId) => {
        // A seat that starts running again gets one notice for its open rows whose last wake failed (5b) and that no other
        // recovery owns: their own wakes can't be staged again. It runs after the registration's own transaction
        // (a launch can register inside one), so the notice is never written or announced for a start that rolls back.
        setImmediate(() => {
          try {
            const seat = db.prepare("SELECT session_name, created_at FROM sessions WHERE node_id = ? AND status = 'running' ORDER BY rowid DESC LIMIT 1")
              .get(nodeId) as { session_name: string; created_at: string } | undefined;
            // Only the wakes that failed before this session started.
            if (seat) queueRepoInstance.noticeMissedWakes(seat.session_name, seat.created_at);
          } catch (error) {
            warn(`[queue] could not notice the missed wakes of a seat that started running: ${error instanceof Error ? error.message : String(error)}`);
          }
        });
        const rig = db.prepare("SELECT r.name AS name FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?")
          .get(nodeId) as { name: string } | undefined;
        if (!rig) return;
        // The hook runs after the seat's running row is written, so a failed read warns and leaves the name as it
        // is (the next start arms it) instead of failing the status write.
        let held: boolean;
        try {
          held = watchdogJobsRepoInstance.listExactTuple(PARKED_OWNER_POLICY_NAME, makeRigAnchor(rig.name), null)
            .some((job) => job.state === "active" || job.state === "stopped");
        } catch (error) {
          warn(
            `[watchdog] could not read ${PARKED_OWNER_POLICY_NAME}/${makeRigAnchor(rig.name)} for a running seat and ` +
            `left it for the next start: ${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
        if (held) return;
        arm(rig.name, (job) => watchdogJobsRepoInstance.ensureAutoRegistrationAtStartup(job, warn));
      };
    }

    // #3395: daemon start ensures one seat-pool job per model member with a stored block, through the repository's
    // stopped-row-wins resolver; one node that fails warns and never stops the others or the daemon. Unarmed, a daemon
    // with a pool block warns once with the missing entry point; one with no pool block is unchanged.
    if (seatPoolArmed.armed) {
      reconcileSeatPoolsAtStartup(seatPoolRegistration);
    } else if (db.prepare(
      "SELECT 1 FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.pool IS NOT NULL AND r.archived_at IS NULL LIMIT 1",
    ).get()) {
      console.warn(`[seat-pool] ${seatPoolNotArmedText(seatPoolArmed)}; no seat-pool job registered`);
    }

    // OPR.0.5.6.1 — the two digest windows as idempotent watchdog jobs (AM-F1:
    // the flush rides the same named substrate; restart-durable by the same
    // SQLite schedule; a daemon down across a window flushes on the next tick).
    {
      const ensureDigestJob = (window: "4h" | "daily", intervalSeconds: number) => {
        watchdogJobsRepoInstance.ensureAutoRegistrationAtStartup({
          policy: "delivery-digest-flush",
          targetSession: `delivery-digest-${window}@kernel`,
          registeredBySession: "daemon@kernel",
          intervalSeconds,
          activeWakeIntervalSeconds: null,
          scanIntervalSeconds: null,
          specYaml: `policy: delivery-digest-flush\ntarget:\n  session: delivery-digest-${window}@kernel\ncontext:\n  window: ${window}\n`,
        }, (message) => console.warn(message));
      };
      ensureDigestJob("4h", 4 * 60 * 60);
      ensureDigestJob("daily", 24 * 60 * 60);
    }

    // B8 / slice-07 A3 — the MODEL-DIVERGENCE MONITOR: cause-agnostic effective-vs-pinned
    // comparison at the earliest reliable per-runtime read, one verdict per occupant generation,
    // LOUD four-channel proclamation on divergence (orch seats + operator + oversight + an alert row
    // to the default person). Channel targets per the desk ruling 2026-08-21: orch = the seat's
    // own rig's orch.* seats; operator = derived from workspace.operator_seat_name (never
    // hardcoded); oversight = the fleet judgment seat, locally resolvable or a NAMED deferral
    // (no daemon-side cross-host send seam exists yet — the deferral names that, never silence).
    {
      const { ModelDivergenceMonitor, proclaimedInEventLog } = await import("./domain/model-divergence/model-divergence-monitor.js");
      const OVERSIGHT_SEAT = "watch-lead@oversight";
      const modelDivergenceMonitor = new ModelDivergenceMonitor({
        processCensus: modelCensus,
        listPinnedSeats: () => {
          const rows = db.prepare(`
            SELECT n.id AS nodeId, r.id AS rigId, r.name AS rigName, n.runtime AS runtime, n.model AS pinnedModel,
                   (SELECT s.session_name FROM sessions s
                     WHERE s.node_id = n.id AND s.status = 'running'
                     ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS sessionName
              FROM nodes n JOIN rigs r ON r.id = n.rig_id
             WHERE n.model IS NOT NULL AND n.model <> ''
          `).all() as Array<{ nodeId: string; rigId: string; rigName: string; runtime: string | null; pinnedModel: string; sessionName: string | null }>;
          return rows
            .filter((row): row is typeof row & { sessionName: string } => row.sessionName !== null)
            .map((row) => ({ ...row, generation: sessionRegistry.currentOccupantGenerationForSession(row.sessionName) }));
        },
        readEffectiveModel: (seat, cycle) => currentModelReader.readEffectiveModel(seat, cycle),
        sendToSession: async (target, message, deliveryId) => {
          try {
            const previous = deliveryId ? outboxHandlerInstance.getById(deliveryId) : null;
            const payload = previous?.guardBinding ? previous.body : message;
            const result = await sessionTransport.send(target, payload, { deliveryId, actorSession: "model-monitor@system", openrigNotice: true, auditPointer: deliveryId,
              wake: { decider: "model-divergence-notice", kind: "notice", subject: target, evidenceKey: deliveryId ?? createHash("sha256").update(payload).digest("hex").slice(0, 32) } });
            return result.ok ? { ok: true, outcome: result.outcome } : { ok: false, error: result.error };
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        },
        resolveOrchSeats: (rigName) => (db.prepare(`
          SELECT s.session_name AS sessionName
            FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
           WHERE r.name = ? AND s.status = 'running' AND n.logical_id LIKE 'orch.%'
        `).all(rigName) as Array<{ sessionName: string }>).map((row) => row.sessionName),
        resolveOperatorSeat: () => {
          const value = deps.settingsStore?.resolveOne("workspace.operator_seat_name").value;
          return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
        },
        resolveOversightSeat: () => {
          const row = db.prepare("SELECT session_name FROM sessions WHERE session_name = ? AND status = 'running' LIMIT 1").get(OVERSIGHT_SEAT);
          return row ? OVERSIGHT_SEAT : null;
        },
        // One alert row to the default person per occurrence (model-divergence/notify-person.ts).
        notifyPerson: personNotifier({ loadRegistry: () => loadHumanRegistry(), queue: queueRepoInstance }),
        recordProclamation: (proclamation) => {
          eventBus.emit({
            type: "seat.model_divergence",
            rigId: proclamation.rigId,
            nodeId: proclamation.nodeId,
            sessionName: proclamation.sessionName,
            runtime: proclamation.runtime,
            pinnedModel: proclamation.pinnedModel,
            effectiveModel: proclamation.effectiveModel,
            diagnosis: proclamation.diagnosis,
            occurrenceId: proclamation.occurrenceId,
            channels: proclamation.channels,
          });
        },
        wasProclaimed: proclaimedInEventLog(db),
      });
      modelDivergenceMonitor.startPolling(60_000);
      deps.modelDivergenceMonitor = modelDivergenceMonitor;
      savedSettingsHealth.startPolling(60_000);
      deps.savedSettingsHealth = savedSettingsHealth;
    }

    // OPR.0.4.6.WF1 FR-4: the workflow startup resume sweep — re-arm
    // keepalives, reissue lost post-commit nudges (pending frontier
    // packets never nudged), surface stuck instances. Runs after the
    // watchdog + transport are wired so re-nudges actually deliver.
    // Failures are logged, never fatal: a sweep problem must not
    // bring the daemon down.
    if (workflowRuntime && queueRepoForWorkflow) {
      try {
        const { runWorkflowBootSweep } = await import("./domain/workflow-boot-sweep.js");
        await runWorkflowBootSweep({
          instanceStore: workflowRuntime.instanceStore,
          queueRepo: queueRepoForWorkflow,
          watchdogJobsRepo: watchdogJobsRepoInstance,
          log: (line) => console.log(line),
          // OPR.0.4.6.WF5 FR-2 class (b): the sweep leg of detection.
          ensureStuckExceptionItem: workflowExceptionEnsurer,
          reconcileStuckExceptions: () => workflowRuntime?.reconcileStuckExceptions() ?? 0,
        });
      } catch (err) {
        console.warn(
          `workflow boot sweep: failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // W1 (transactional closure) FR — the wake-intent RECOVERY SWEEP. Deliver
    // any wake intents a crash left committed-but-undelivered (the terminal txn
    // committed, so the intent is durable, but the process died before the
    // post-commit deliver). Non-fatal — a sweep failure must not bring the daemon down.
    // No periodic timer (ruled out of scope): a transient failure lands the row
    // in a VISIBLE state and is retried on the next start. Prior-process claims were
    // reconciled before current-process producers started. Each recovered notification
    // is a real seat delivery, so the sweep is not awaited here: index.ts starts it once
    // the daemon listens, and stops it first on shutdown.
    wakeRecovery = createWakeRecovery(queueRepoInstance, reconciledWakeIntents);
  }

  // Context monitor — constructed before createApp so routes can access pollOnce for refresh.
  // Caller (index.ts) starts polling after listen.
  // Slice 27: wire ClaudeCompactionEnforcer when sessionTransport is
  // available (it always is in the assembled deps; the conditional keeps
  // the type narrow for downstream consumers).
  const { ContextMonitor } = await import("./domain/context-monitor.js");
  const { ClaudeCompactionEnforcer } = await import("./domain/claude-compaction-enforcer.js");
  // Who can act on a recovery notice: an agent whose own managed compaction this enforcer records as failing can't.
  // Called only from later polls and notices, after compactionEnforcer (next line) is initialized; a constructor-time call would hit its TDZ.
  const recoveryInability = (session: string): string | null => compactionEnforcer ? recordedRecoveryInability(db, compactionEnforcer, session) : null;
  const compactionEnforcer = deps.sessionTransport
    ? new ClaudeCompactionEnforcer(
        new ContextPackSettingsStore(),
        deps.sessionTransport,
        // GHOST-STAGE (b): resolve the LIVE occupant generation (atom-B tenure ledger) for a session
        // so a stage minted by a retired generation is refused for the successor. null = UNKNOWN → the
        // gate is inert (never compares a stale generation as if live).
        {
          onPreparationFailure: (failure) => reportPreparationFailure(db, queueRepoInstance, failure, recoveryInability),
          onHeldNoticesRecheck: (sessionName) => recheckHeldNotices(db, queueRepoInstance, sessionName, recoveryInability),
          onRestoreDeliveryFailure: (failure) => reportRestoreDeliveryFailure(db, queueRepoInstance, failure, { unable: recoveryInability }),
          onRestoreDeliveryComplete: (receipt) => reportRestoreDeliveryFailure(db, queueRepoInstance, receipt, { completed: true, unable: recoveryInability }),
          onRestoreUptakeUnknown: (unknown) => reportRestoreUptakeUnknown(db, queueRepoInstance, unknown, recoveryInability),
          onRestoreUptakeSettled: (settled) => settleRestoreUptakeNotice(queueRepoInstance, settled),
          // #3688: a cancel, a new attempt or a replaced occupant settles the notices its debt opened.
          onCompactionDebtEnded: (ended) => settleCompactionNotices(queueRepoInstance, ended),
          terminalPolicies: new TerminalPolicyStore(db),
          resolveOccupantGeneration: (sessionName) =>
            sessionRegistry.currentOccupantGenerationForSession(sessionName),
          // An adopt of the same native occupant (reconcile, bind, self-attach) keeps its attempts and owed steps.
          sameOccupantByAdoption: (sessionName, a, b) => sessionRegistry.isSameOccupantForSession(sessionName, a, b),
          // #3389: the post-compaction steps wait for the seat's own SessionStart(compact) report, as the daemon recorded it.
          compactSignalSince: (sessionName, sinceMs, generation) =>
            agentActivityStore.findCompactSessionStart({ sessionName, sinceMs, generation }),
          lastConversationMessageAt: createLastConversationMessageAt(db, eventBus, {
            isPerson: (address) => queueRepoInstance.isPersonAddress(address) && !queueRepoInstance.isSharedChannel(address),
            operatorSession: () => readReceivingAgentSetting().session ?? KERNEL_OPERATOR_SESSION,
            addresses: (sessionName) => sessionRegistry.sessionAddresses(sessionName),
          }),
          onPostRestoreComplete: (receipt) => {
            recordManagedWidthReceipt(
              receipt,
              watchdogJobsRepoInstance,
              watchdogHistoryLogInstance,
            );
          },
          // Seat freshness: OpenRig's unedited blocks are refreshed just before /compact, and the restore request says once
          // what changed, recorded as told when that request is delivered.
          seatFreshnessBeforeCompact: (seat) => seatFreshnessBeforeCompaction({ db,
            claudeManagedBlockFile: (rigId) => rigRepo.getRigClaudeManagedBlockFile(rigId),
            seatSkillsLineYes: () => { try { return readFootprintAnswer(new ContextPackSettingsStore()).state === "yes"; } catch { return false; } },
            claudeLaunch: (nodeId) => sessionRegistry.latestClaudeLaunch(nodeId) }, seat),
          seatFreshnessDelivered: (seat, text) => seatFreshnessDelivered({ db }, seat, text),
        },
      )
    : undefined;
  // A send to a seat this enforcer is compacting or restoring is delivered as always, with a notice of what it recorded.
  if (compactionEnforcer) deps.sessionTransport?.setCompactionObserver((sessionName) => compactionEnforcer.observedCompaction(sessionName));
  // 51-08 A1 — the over-time series rides the SAME 30s tick (PM decision 1):
  // context lane appends beside the existing persist; the provider-window lane
  // drains the same statusline cache directory the read model scans.
  const { UsageSamplesStore, providerWindowSamplesFromSignals } = await import("./domain/usage-samples-store.js");
  const usageSamplesStore = new UsageSamplesStore(db);
  const startupContinuation = new SeatLifecycleService({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter,
    startupOrchestrator, runtimeAdapters: runtimeAdaptersMap, startupTransport: sessionTransport });
  const contextMonitor = new ContextMonitor(db, contextUsageStore, claudeAdapter, compactionEnforcer, {
    "claude-code": claudeAdapter,
    codex: codexAdapter,
    pi: piAdapter,
    omp: ompAdapter,
    "omp-tui": ompTuiAdapter,
  }, usageSamplesStore, () => providerWindowSamplesFromSignals(
    collectClaudeSignalsFromProviderUsageDirectory(
      providerUsageDirectory(OPENRIG_HOME),
      undefined,
      legacyProviderUsageDirectory(OPENRIG_HOME),
    ),
  ), (seat, expected) => startupContinuation.continueStartup(seat, { afterSignIn: expected }));
  deps.contextMonitor = contextMonitor;
  // OPR.0.4.3.14 — expose the SAME enforcer instance to routes for the manual
  // compaction trigger. Sharing one instance with ContextMonitor is what makes
  // the manual back-half drain through the auto poll loop (no second path).
  deps.compactionEnforcer = compactionEnforcer;
  // #3688: a removed seat's open compaction notices close; nothing is left to deliver to or take up their steps.
  wireCompactionNoticeSeatRemoval(eventBus, queueRepoInstance, seatNameCarried(db));
  // A person's accept on a context repair's Needs you card applies it, whichever surface it was answered on.
  {
    const { wireContextRepairAnswers, daemonCheckDeps } = await import("./domain/context-check-service.js");
    wireContextRepairAnswers(eventBus, queueRepoInstance, () => daemonCheckDeps(db, contextPackLibrary));
  }
  const { PiCompactionService } = await import("./domain/pi-compaction-service.js");
  const { PiCompactionRequestStore } = await import("./domain/pi-compaction-request-store.js");
  if (sessionTransport) deps.piCompactionService = new PiCompactionService({
    requestStore: new PiCompactionRequestStore(nodePath.join(OPENRIG_HOME, "state", "pi-compaction-requests")),
    readSidecar: session => piAdapter.readRunnerSidecar(session).state,
    // The agent's ordinary guarded send path (session transport + delivery guard),
    // not a raw tmux write: drafts, holds, prompts and the occupant are respected.
    send: (session, text, opts) => sessionTransport.send(session, text, opts),
    terminalPolicies: new TerminalPolicyStore(db),
  });

  // GHOST-STAGE (e/Class-B) — construct the canonical OccupantInvalidator now that both Class-A deps
  // exist (the enforcer's in-mem maps 1a-1f + the context sidecar 2a). Injected into SeatHandoverService
  // via the app context so commit()'s re-key call FIRES (it was a no-op until wired). An absent enforcer
  // (degraded boot, no sessionTransport) falls back to a sidecar-only invalidator — never throws.
  const { DefaultOccupantInvalidator } = await import("./domain/occupant-invalidator.js");
  deps.occupantInvalidator = new DefaultOccupantInvalidator({
    enforcer: compactionEnforcer ?? { invalidateOccupant: () => {} },
    contextUsage: contextUsageStore,
    // (e/Class-B) watchdog store — armed jobs the retiring generation registered for its own seat stop at swap.
    watchdog: watchdogJobsRepoInstance,
    // The names that reach a seat, so a job addressed to its logical or physical spelling counts as its own.
    addresses: sessionRegistry,
    // (e/Class-B) queue store — in-progress items claimed by the retiring generation release to pending.
    queue: queueRepoInstance,
    log: (msg) => console.warn(msg),
  });

  // Slice 16 — finish any runtime switch a stop interrupted, from its durable record, before the daemon serves:
  // before its commit the predecessor keeps the seat; after it the successor does and the predecessor is retired.
  {
    const { SeatRuntimeSwitchService } = await import("./domain/seat-runtime-switch-service.js");
    const { SeatHandoverService } = await import("./domain/seat-handover-service.js");
    const lifecycle = { db, rigRepo, sessionRegistry, discoveryRepo, eventBus, tmuxAdapter,
      runtimeAdapters: runtimeAdaptersMap, sessionEnv: launchSessionEnv, runtimeSessionEnv, tmuxOptionDefaults,
      occupantInvalidator: deps.occupantInvalidator, activityOracle: seatActivityService, openrigHome: OPENRIG_HOME };
    const switches = new SeatRuntimeSwitchService({ ...lifecycle, queueRepo: queueRepoInstance });
    for (const warning of await switches.recoverAll()) console.warn(`[runtime-switch] recovery: ${warning}`);
    const handovers = new SeatHandoverService(lifecycle);
    for (const warning of await handovers.recoverInterruptedClaudeForks()) console.warn(`[claude-fork] recovery: ${warning}`);
  }

  // OPR.0.3.4.9 — periodic snapshot scheduler (crash-insurance floor).
  const { PeriodicSnapshotScheduler } = await import("./domain/periodic-snapshot-scheduler.js");
  // OPR.0.5.3.10 — the snapshot tick shares ONE census across all rigs/seats.
  const { ProcessCensus: SnapshotProcessCensus } = await import("./domain/process-census.js");
  const snapshotProcessCensus = new SnapshotProcessCensus();
  const periodicSnapshotScheduler = new PeriodicSnapshotScheduler({
    db, snapshotCapture, snapshotRepo,
    // OPR.0.4.3.20 FR-4 — refresh live tokens before each periodic snapshot serializes.
    sessionRegistry, resumeMetadataRefresher,
    processCensus: snapshotProcessCensus,
  });
  deps.periodicSnapshotScheduler = periodicSnapshotScheduler;

  // OPR.0.4.3.21 — daemon event-loop health instrumentation. Constructed once
  // per daemon and wired into deps so `/healthz` can surface wedge evidence
  // (loop lag / last-tick age) and the expensive topology routes are timed.
  const { EventLoopMonitor } = await import("./domain/event-loop-monitor.js");
  const { RouteTimingRecorder } = await import("./domain/route-timing-recorder.js");
  const requestPhaseObserver = slowOpRecorder?.recordDiagnostic ? new RequestPhaseObserver(slowOpRecorder) : undefined;
  deps.requestPhaseObserver = requestPhaseObserver;
  const eventLoopMonitor = new EventLoopMonitor({ onTick: (at, previous) => requestPhaseObserver?.tick(at, previous) });
  const routeTimingRecorder = new RouteTimingRecorder();
  deps.eventLoopMonitor = eventLoopMonitor;
  // The host CPU sampler starts here, so `GET /api/ps/resources` has a measurement one interval after boot.
  const { HostResources } = await import("./domain/host-resources.js");
  deps.hostResources = new HostResources({ openrigHome: getOpenRigHome(), database: dbPath });
  deps.terminalReachability = terminalReachability;
  deps.routeTimingRecorder = routeTimingRecorder;
  // S20 — bind provenance rides the health surface (absent = legacy healthz body).
  deps.bindPlan = opts?.bindPlan;

  // Hermeticity (hotfix FIX 2): the REAL daemon
  // constructs the drift observer here with an eagerly-warmed mode cache — the
  // boot-time warm the observer's constructor used to do. Constructing it at
  // the boot boundary (not inside createApp) is what keeps test-built apps
  // from ever shelling `claude --help`.
  const { PermissionDriftObserver, ClaudePermissionModeCache } = await import("./domain/permission-drift-observer.js");
  const permissionModes = new ClaudePermissionModeCache();
  permissionModes.warm();
  deps.permissionDriftObserver = new PermissionDriftObserver({ db, permissionModes });

  // S10 (OPR.0.5.5.10) — activate the gateway as an IN-DAEMON SUBSYSTEM at boot (M1 §3 as
  // amended: no child process, no connector wire — the shipped dispatcher + durable buffer
  // composed in-process, the Slack delivery/inbound services wired from config + secrets).
  // start() never throws: a wiring failure surfaces as state=failed on the health surface and
  // boot proceeds. An unconfigured connector is an INERT wire (honest refusal class, no ops,
  // no drivers) — `rig slack status` names what is missing.
  const { GatewaySubsystem } = await import("./domain/gateway/gateway-subsystem.js");
  const { buildSlackGatewayWire, makeHumanReplyResolver } = await import("./domain/gateway/slack/slack-subsystem.js");
  const { createRelayInboundHandler } = await import("./domain/gateway/relay-inbound.js");
  const effectiveOpenRigHome = getOpenRigHome();
  const gatewaySubsystem = new GatewaySubsystem({
    home: effectiveOpenRigHome,
    wire: () => buildSlackGatewayWire({
      home: effectiveOpenRigHome,
      queueRepo: queueRepoInstance,
      resolveHumanReply: makeHumanReplyResolver(queueRepoInstance, deps.missionControlWriteContract, effectiveOpenRigHome),
      filesAllowlist: () => deps.filesAllowlist ?? [],
      log: (m) => console.log(`[gateway] ${m}`),
    }),
    log: (m) => console.log(`[gateway] ${m}`),
  });
  gatewaySubsystem.start();
  deps.gatewaySubsystem = gatewaySubsystem;
  if (deps.missionControlWriteContract) {
    deps.relayInboundHandler = createRelayInboundHandler({
      home: effectiveOpenRigHome,
      queueRepo: queueRepoInstance,
      missionControlWriteContract: deps.missionControlWriteContract,
      missionControlActionLog: deps.missionControlActionLog,
    });
  }
  // OPR.0.5.6.1 — bind the delivery policies' late gateway ref.
  lateGatewayDispatch.fn = (op, ref, payload, opts) => gatewaySubsystem.dispatch(op, ref, payload, opts);

  // `ui.enabled` (default on): serve the web UI pages and assets, and start the packaged Studio. Read once at start.
  deps.webUiEnabled = opts?.webUiEnabled ?? new ContextPackSettingsStore().resolveOne("ui.enabled").value === true;
  // /api browser boundary: this machine's exact Tailscale MagicDNS name, looked up on demand.
  deps.selfNameDiscovery = () => discoverTailscaleSelfNames({ timeoutMs: 1500 });
  const { app, injectWebSocket, closeWebSocketConnections, closeTerminalSessions } = createAppWithWebSocket(deps);
  selfApp = app;

  // The fleet inventory export: this daemon's own seats are read through its own routes, in process, so they're the
  // same records a registered daemon serves over http. Started with the connector once the listener is up.
  {
    const { FleetInventoryExporter, loadInventoryRegistry } = await import("./domain/network/fleet-inventory.js");
    const { MachineDirectory, writeCoreReport } = await import("./domain/network/machine-directory.js");
    // Where this machine's environment provides the directory file, this build's version and capabilities beside it.
    try {
      const { BUILD_INFO } = await import("./build-info.js");
      if (writeCoreReport({ coreVersion: BUILD_INFO.semver })) console.log("[network] wrote hosted/core-report.json");
    } catch (error) {
      console.log(`[network] couldn't write hosted/core-report.json: ${(error as Error).message}`);
    }
    const { NetworkInstallationStore } = await import("./domain/network/network-installations.js");
    const { NetworkBindingStore } = await import("./domain/network/network-bindings.js");
    const { getSelfHostId } = await import("./domain/hosts/fanout-contract.js");
    const bindings = new NetworkBindingStore(db, OPENRIG_HOME);
    const installationStore = new NetworkInstallationStore(db, OPENRIG_HOME, { selfHostId: getSelfHostId,
      seatState: (nodeId, sessionName) => {
        const stopped = nodeExecutorConfirmedStopped(db, nodeId);
        return { stopped, activity: stopped ? null : seatActivityService.getSeatStateBySession(sessionName) };
      },
      // Each listed seat's provider hold goes with its runtime: the hold in force for the seat's current occupant, as the wake
      // decision reads it. A seat whose occupant the ledger can't name reads unknown, and is left out of the map (never a clear).
      providerHold: providerHoldReader(providerHoldsStore, (nodeId) => sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid ?? null) });
    deps.fleetInventory = new FleetInventoryExporter({
      installations: installationStore,
      // One existing refresh for runtimes, provider wake holds and bounded observed execution facts, shared or not.
      identities: { refreshRuntimes: (installation) => installationStore.refreshRuntimes(bindings, installation) },
      // Each enrollment's machine directory, read in the same rounds, shared or not; a provided directory file is read too.
      directory: new MachineDirectory(),
      activeBindings: () => bindings.active(),
      loadRegistry: () => loadInventoryRegistry(),
      readLocal: async (path) => {
        const res = await app.request(path);
        let body: unknown = null;
        try { body = await res.json(); } catch { /* not JSON: the read is partial */ }
        return { status: res.status, body };
      },
      log: (line) => console.log(`[network] ${line}`),
    });
  }

  return { app, db, deps, contextMonitor, eventLoopMonitor, injectWebSocket, closeWebSocketConnections, closeTerminalSessions, wakeRecovery, walCheckpointer,
    providerCredentialNames: providerAuthCredentialNames(providerAuthEnv) };
}

/**
 * herdr-app: one provider per client (app home), created on first use. Viewers carry this instance's label, so a second
 * OpenRig daemon never claims them; one `hc events` watcher brings every client's layout in line when a viewer ends
 * outside OpenRig. Resolving a provider is passive (a status, a preview, the CLI's availability probe): the viewers
 * folder and the watcher start only for owned-view work, or for views a recorded journal already owns, which get their
 * provider back at start (`recovered`). `stop` ends only OpenRig's own watcher child and timers.
 */
export async function createHerdrAppProviders(opts: {
  /** OpenRig's private herdr-app folder: `clients/` (journals) and `viewers/` (the viewers' cwd). */
  herdrAppDir: string;
  daemonInstance: string;
  hcEnv: NodeJS.ProcessEnv;
  hc: import("./domain/terminal/herdr-app-transport.js").HcRunner;
  defaultAppHome: () => string;
  spawnFn?: typeof spawn;
}): Promise<{
  resolve: (target: { appHome?: string }) => import("./domain/terminal/herdr-app-provider.js").HerdrAppProvider | null;
  recovered: Promise<void>;
  stop: () => void;
}> {
  const { HerdrAppProvider } = await import("./domain/terminal/herdr-app-provider.js");
  const { HerdrAppClientFiles } = await import("./domain/terminal/herdr-app-state.js");
  const { HerdrAppClient, createAppSocketExchange, herdrAppSocketPath } = await import("./domain/terminal/herdr-app-transport.js");
  const { installRigMods, describeModInstall } = await import("./domain/terminal/herdr-app-install.js");
  const providers = new Map<string, InstanceType<typeof HerdrAppProvider>>();
  let stopped = false;
  const watch = createHerdrAppWatcher({
    daemonInstance: opts.daemonInstance,
    env: opts.hcEnv,
    ...(opts.spawnFn ? { spawnFn: opts.spawnFn } : {}),
    reconcileAll: () => {
      // What the running daemon notices (a viewer herdr-core brought back as a shell, one that ended) is reported as at
      // start: once recorded, a later start has nothing new to report.
      for (const provider of providers.values()) {
        void provider.reconcile().then((notes) => { for (const note of notes) console.warn(`[herdr-app] ${note}`); }).catch(() => {});
      }
    },
  });
  const ownWork = () => {
    if (stopped) return;
    fs.mkdirSync(nodePath.join(opts.herdrAppDir, "viewers"), { recursive: true });
    watch();
  };
  const resolve = (target: { appHome?: string }) => {
    const appHome = target.appHome ? target.appHome : opts.defaultAppHome();
    if (!nodePath.isAbsolute(appHome) || appHome.includes("\0")) return null;
    const key = nodePath.resolve(appHome);
    let provider = providers.get(key);
    if (!provider) {
      provider = new HerdrAppProvider({
        files: new HerdrAppClientFiles(key, nodePath.join(opts.herdrAppDir, "clients")),
        app: new HerdrAppClient(createAppSocketExchange(herdrAppSocketPath(key))),
        hc: opts.hc,
        daemonInstance: opts.daemonInstance,
        viewerCwd: nodePath.join(opts.herdrAppDir, "viewers"),
        ensureMods: async () => {
          const installed = await installRigMods(key);
          if (!installed.ok) return { ok: false, error: describeModInstall(installed) };
          // A folder the person changed stays theirs and the view opens with it; the open says so.
          return { ok: true, ...(installed.refused.length || installed.error ? { notes: [describeModInstall(installed)] } : {}) };
        },
        ownWork,
      });
      providers.set(key, provider);
    }
    return provider;
  };
  // Views OpenRig already owns keep an owner across a restart: each journal that still records views or pending ends
  // gets its provider back, the watcher starts, and a reconcile writes viewers that ended while the daemon was down.
  const recovered = (async () => {
    const clientsDir = nodePath.join(opts.herdrAppDir, "clients");
    let journals: string[] = [];
    try { journals = (await fs.promises.readdir(clientsDir)).filter((name) => name.endsWith(".json")); } catch { return; }
    for (const name of journals) {
      if (stopped) return;
      try {
        const recorded = JSON.parse(await fs.promises.readFile(nodePath.join(clientsDir, name), "utf8")) as { appHome?: unknown; views?: unknown[]; pendingEnds?: unknown[] };
        if (typeof recorded.appHome !== "string" || !(recorded.views?.length || recorded.pendingEnds?.length)) continue;
        const provider = resolve({ appHome: recorded.appHome });
        if (!provider) continue;
        ownWork();
        // What changed while the daemon was down is reported here, a viewer herdr-core brought back as a shell included.
        for (const note of await provider.reconcile().catch(() => [] as string[])) console.warn(`[herdr-app] ${note}`);
        // A gate still pending when the daemon stopped is followed again, within its recorded window.
        await provider.resumePendingGates().catch(() => {});
      } catch { /* an unreadable journal stays as it is; an open of that app home reports it */ }
    }
  })();
  const stop = () => {
    stopped = true;
    watch.stop();
    for (const provider of providers.values()) provider.stop();
  };
  return { resolve, recovered, stop };
}

/** Watch `hc events` for this daemon's viewer terminals, retrying after exit or a spawn error. */
export function createHerdrAppWatcher(opts: {
  daemonInstance: string;
  env: NodeJS.ProcessEnv;
  reconcileAll: () => void;
  spawnFn?: typeof spawn;
  retryMs?: number;
  maxRetryMs?: number;
}): (() => void) & { stop(): void } {
  const spawnChild = opts.spawnFn ?? spawn;
  const retryMs = opts.retryMs ?? 5_000;
  const maxRetryMs = opts.maxRetryMs ?? 5 * 60_000;
  // Doubles after each child that ends without output (hc missing or failing), back to retryMs once one reports.
  let nextRetryMs = retryMs;
  let herdrAppEvents: import("node:child_process").ChildProcess | null = null;
  let herdrAppReconcile: ReturnType<typeof setTimeout> | null = null;
  let herdrAppRetry: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const watchHerdrApp = () => {
    if (herdrAppEvents || stopped) return;
    const child = spawnChild("hc", ["events", "--json", "--label", `openrig.daemon=${opts.daemonInstance}`], { stdio: ["ignore", "pipe", "ignore"], env: opts.env });
    herdrAppEvents = child;
    child.stdout?.on("data", () => {
      nextRetryMs = retryMs;
      if (herdrAppReconcile) return;
      herdrAppReconcile = setTimeout(() => {
        herdrAppReconcile = null;
        opts.reconcileAll();
      }, 200);
      herdrAppReconcile.unref?.();
    });
    const restart = () => {
      if (herdrAppEvents !== child) return;
      herdrAppEvents = null;
      if (stopped) return;
      herdrAppRetry = setTimeout(() => { herdrAppRetry = null; watchHerdrApp(); }, nextRetryMs);
      nextRetryMs = Math.min(nextRetryMs * 2, maxRetryMs);
      herdrAppRetry.unref?.();
    };
    child.on("error", restart);
    child.on("exit", restart);
    child.unref();
  };
  // Shutdown: only OpenRig's own child and timers. Viewers, layouts and journals are left as they are.
  const stop = () => {
    stopped = true;
    if (herdrAppRetry) { clearTimeout(herdrAppRetry); herdrAppRetry = null; }
    if (herdrAppReconcile) { clearTimeout(herdrAppReconcile); herdrAppReconcile = null; }
    const child = herdrAppEvents;
    herdrAppEvents = null;
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
  };
  return Object.assign(watchHerdrApp, { stop });
}
