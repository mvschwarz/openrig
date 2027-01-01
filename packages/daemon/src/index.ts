import { beginStartupPhase, recordStartupPhase } from "./domain/startup-phase-timing.js";
import { cachedHookReviewCandidates, makeKernelHookReviewReader } from "./domain/kernel-hook-review.js";
import { serve, type ServerType } from "@hono/node-server";
import fs from "node:fs";
import os from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { localStudioIdentity, registerInstallingPerson, teamFolderRoots } from "./domain/studio-local-identity.js";
import { ghConfigDir, vercelGlobalDir } from "./domain/studio-signin-folders.js";
import { keepStudioNotice, packagedStudio, startManagedStudio, studioReadyEntry, studioUiCapabilities, StudioStaysOff, StudioWorkspaceNotReady, writeStudioUiConfig } from "./domain/studio-startup.js";
import { readStudioEnvironment } from "./domain/studio-environment.js";
import { z } from "zod";
import { configFileStamp } from "./domain/config-file-stamp.js";
import { studioFilesRoots, studioAutoTeamRoots, studioOwner, studioOwnerTimeZone, studioUiConfigChange, STUDIO_FILES_SETTING_NOTICE } from "./domain/studio-local-composition.js";
import { NO_SERVED_ORIGINS, serveWatch, previewOriginPorts, tailscaleCli, type ServedOrigins } from "./domain/studio-origins.js";
import { StudioCleanupPending, type StudioRuntime } from "./domain/studio-runtime.js";
import { installStudioApp, runtimeReport } from "./domain/studio-install-app.js";
import { appSkillsOf } from "./domain/studio-app-skills.js";
import { appAgentDepsOf, refreshAppAgentsQuietly } from "./domain/studio-app-agent.js";
import { announceTurningOn, checkTurnOn, readStudioConfig, reportWhileStudioRuns, shippedStudioApp, shippedStudioApps, turnOnInStudioConfig } from "./domain/studio-enable-app.js";
import { formatDaemonHostForUrl } from "./domain/daemon-url.js";
import { getDaemonVersion } from "./domain/daemon-version.js";
import { launchExecutable } from "./domain/seat-launch-environment.js";
import path from "node:path";
import { networkInterfaces } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { endProbeGroupsOnStartupSignal, stopRuntimeProbes } from "./adapters/bounded-probe-exec.js";
import { closeHttpServer, createDaemonShutdown, DAEMON_SHUTDOWN_RECEIPT, DAEMON_STATE_BY_LAUNCHER_ENV, trackHttpServerResponses, startWindowsDaemonControl, DAEMON_LISTEN_FAILED_EXIT_CODE, DAEMON_SUPERVISOR_ENV, occupiedPortGuidance } from "./daemon-shutdown.js";
import { entryListenEndpoints, listenerPortHeld, listenerTally, ownPidNamespace, publishDaemonState, removeOwnDaemonState } from "./daemon-state-record.js";
import { readOpenRigEnv, OPENRIG_HOME } from "./openrig-compat.js";
import { makeOperatorDeliveryEngine } from "./domain/gateway/operator-delivery-engine.js";
import { resolveDaemonDbPath } from "./daemon-db-path.js";
import { daemonEntryArguments } from "./daemon-entry-arguments.js";
import { createGuestActivityApp } from "./server.js";
import { createDaemon } from "./startup.js";
import { startLifecycleHeartbeat, type LifecycleHeartbeat } from "./db/heartbeat-worker.js";
import { recordLaunchingSessionEnv, removeParentSessionEnv } from "./domain/parent-session-env.js";
import { exposureLogLine, resolveBindPlan } from "./domain/bind-plan.js";
import { watchForTailnet } from "./domain/tailnet-listener-watch.js";
import { getSelfHostId, getSelfHostIdSource } from "./domain/hosts/fanout-contract.js";
import { runQueueRetentionSweep, RETENTION_DEFAULTS, type RetentionSweepSummary } from "./domain/queue-retention.js";
import { answerOpenQueueWaits } from "./domain/queue-read-wait.js";
import {
  createStuckSweepStatus,
  resolveStuckSweepIntervalSeconds,
  runStuckSweep,
} from "./domain/queue-stuck-sweep.js";
import { runRemoteBlockerPass, type RemoteHostReads } from "./domain/remote-blocker.js";
import { loadHostRegistry } from "./domain/hosts/hosts-registry-reader.js";
import { seatEvidenceReader } from "./domain/seat-evidence.js";
import { seatSignedOut } from "./domain/agent-activity-store.js";
import {
  createWakeLadderStatus,
  makePromptKindReader,
  makePromptStateReader,
  resolveWakeRetryIntervalSeconds,
  runWakeLadderTick,
  WakeLadderScheduler,
} from "./domain/queue-wake-ladder.js";
import {
  assertBindAuthInvariant,
  detectTailscaleInterface,
  resolveBearerChecks,
} from "./middleware/auth-bearer-token.js";
import type { SlowOperationInstrumentation } from "./domain/slow-op-recorder.js";
import type { ProviderService } from "./domain/provider/provider-service.js";
import { SettingsStore } from "./domain/user-settings/settings-store.js";
import { startSeatPollers } from "./domain/seat-activity-service.js";
import { startIdentityReconciler } from "./domain/seat-identity-reconciler.js";
import { vendoredCorePluginDir } from "./domain/claude-core-plugin-env.js";
import { followPollIntervals } from "./domain/live-poll-intervals.js";
import {
  ensureOpenRigInstance,
  formatInstanceInitializationConflicts,
} from "./domain/instance-initialization.js";

/** OPR.0.4.3.21 (51elv2) — bound the graceful-shutdown recorder drain. */
export const SLOW_OP_SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;
/** P7 — lifecycle heartbeat cadence; last-seen granularity = this interval. */
export const HEARTBEAT_INTERVAL_MS = 5_000;

/**
 * OPR.0.4.3.21 (51elv2) — drain + close the slow-operation recorder on graceful
 * shutdown and report the process exit code. Returns 0 when the recorder closes
 * cleanly (or is absent), 1 when the drain rejects, times out, or the recorder
 * is in a terminal-failure state — an unproven/lost drain must never look like a
 * clean exit. Bounded by ONE finite timer that stays REFERENCED until the drain
 * settles or times out — it is the only handle that can enforce the bound once
 * the servers and recorder Worker are unreferenced — and is cleared after
 * settlement; adds no retry, queue repair, migration, or supervisor machinery.
 */
export async function drainSlowOpRecorderOnShutdown(
  recorder: Pick<SlowOperationInstrumentation, "flush" | "close"> | undefined,
  opts?: { timeoutMs?: number; log?: (message: string, error?: unknown) => void },
): Promise<number> {
  const drain = recorder?.close ?? recorder?.flush;
  if (!recorder || !drain) return 0;
  const log = opts?.log ?? ((message: string, error?: unknown) => console.error(message, error));
  const timeoutMs = opts?.timeoutMs ?? SLOW_OP_SHUTDOWN_DRAIN_TIMEOUT_MS;

  let drainError: unknown;
  // Track rejection independently of its value: a Promise may reject with a
  // falsey value (undefined / null / false / 0 / ""), which is still a failure.
  let rejected = false;
  let settled = false;
  const drainPromise = Promise.resolve()
    .then(() => drain.call(recorder))
    .then(
      () => { settled = true; },
      (error) => { drainError = error; rejected = true; settled = true; },
    );

  // This finite timer is the ONLY thing keeping shutdown alive long enough to
  // enforce the bound once the servers + recorder Worker are unreferenced, so
  // it must stay referenced (do NOT unref it); it is cleared after settlement.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });

  await Promise.race([drainPromise, timeoutPromise]);
  if (timer) clearTimeout(timer);

  if (!settled) {
    log("[slow-operation] shutdown drain timed out; instrumentation records may be lost");
    return 1;
  }
  if (rejected) {
    log("[slow-operation] shutdown drain failed; instrumentation records may be lost", drainError);
    return 1;
  }
  return 0;
}

/** OPR.0.3.4.9 — extracted for testability. Starts the periodic snapshot
 *  scheduler and updates the ps-projection status when enabled. */
export function startPeriodicSnapshotScheduler(deps: {
  periodicSnapshotScheduler?: { start(intervalMs: number, retentionKeep: number): void };
  psProjectionService: { setPeriodicSnapshotState(active: boolean, intervalSeconds: number): void };
  settingsStore?: { resolveOne(key: string): { value: unknown } };
}): void {
  if (!deps.periodicSnapshotScheduler) return;
  const settingsStore = deps.settingsStore;
  const enabled = settingsStore ? settingsStore.resolveOne("snapshots.periodic.enabled").value === true : true;
  if (!enabled) return;
  const intervalS = settingsStore ? (settingsStore.resolveOne("snapshots.periodic.interval_seconds").value as number) : 300;
  const retentionKeep = settingsStore ? (settingsStore.resolveOne("snapshots.periodic.retention_keep").value as number) : 10;
  deps.periodicSnapshotScheduler.start(intervalS * 1000, retentionKeep);
  deps.psProjectionService.setPeriodicSnapshotState(true, intervalS);
}

/** What a sweep did to the send log's text, for the daemon log: the messages whose text it removed, or, while the first
 *  archive window is open, the date removal may start. Nothing when there was nothing to do. */
export function sendLogRetentionLine(summary: Pick<RetentionSweepSummary, "sendLogScrubbed" | "sendLogKeptUntil">, days: number): string | null {
  const save = "save messages on this machine, once for each rig, with `rig queue outbox-list --rig <rig> --limit -1 --json > <rig>-messages.json` (a message sent to another machine is in that machine's log), or keep all text with `rig config set retention.send_log_text_days 0`.";
  if (summary.sendLogScrubbed > 0)
    return `[queue-retention] Removed the text of ${summary.sendLogScrubbed} completed sent message(s) older than ${days} days; their sender, recipient, times and delivery outcome stay. Before later messages reach that age, ${save}`;
  if (summary.sendLogKeptUntil === "unknown")
    return "[queue-retention] Completed sent messages keep their text: the send log's retention has no recorded start date.";
  if (summary.sendLogKeptUntil)
    return `[queue-retention] Completed sent messages older than ${days} days keep their text until ${summary.sendLogKeptUntil}, the end of the first archive window. Before then, ${save}`;
  return null;
}

/** OPR.0.4.6.FS-1 W2 — start the queue-retention maintenance sweep (arch D3): a
 *  boot sweep + a daily tick that archives aged terminal `queue_transitions`
 *  (never-delete) and prunes `watchdog_history`, `usage_samples`, stream items and
 *  the history-only event types of `events`, and (opt-in) erases closed work
 *  (`retention.closed_content_days`, `retention.closed_metadata_days`), and removes completed send-log text after
 *  `retention.send_log_text_days` (default 90, 0 keeps it), all in bounded batches with
 *  event-loop yields. Reads the `retention.*` settings (baked defaults via
 *  RETENTION_DEFAULTS). Fire-and-forget with error logging — a sweep failure must
 *  never crash the daemon. Returns the daily interval handle (cleared on
 *  shutdown), or null when disabled. */
export function startQueueRetentionScheduler(deps: {
  rigRepo: { db: import("better-sqlite3").Database };
  eventBus?: import("./domain/event-bus.js").EventBus;
  settingsStore?: { resolveOne(key: string): { value: unknown } };
}): ReturnType<typeof setInterval> | null {
  const store = deps.settingsStore;
  const enabled = store ? store.resolveOne("retention.enabled").value === true : true;
  if (!enabled) return null;
  const db = deps.rigRepo.db;
  const num = (key: string, fallback: number): number => {
    const v = store ? store.resolveOne(key).value : fallback;
    return typeof v === "number" ? v : fallback;
  };
  const ledger = (): string | undefined => {
    const v = store ? store.resolveOne("retention.erasure_ledger").value : undefined;
    return typeof v === "string" && v.length > 0 ? v : undefined;
  };
  const runOnce = (): void => {
    // Read once: the log names the window this sweep used, even if the setting changes while it runs.
    const sendLogTextDays = num("retention.send_log_text_days", RETENTION_DEFAULTS.sendLogTextDays);
    void runQueueRetentionSweep(db, {
      eventBus: deps.eventBus,
      nowIso: new Date().toISOString(),
      transitionsRetentionDays: num("retention.transitions_days", RETENTION_DEFAULTS.transitionsRetentionDays),
      watchdogRetentionDays: num("retention.watchdog_days", RETENTION_DEFAULTS.watchdogRetentionDays),
      watchdogKeepPerJob: num("retention.watchdog_keep_per_job", RETENTION_DEFAULTS.watchdogKeepPerJob),
      usageSamplesRetentionDays: num("retention.usage_samples_days", RETENTION_DEFAULTS.usageSamplesRetentionDays),
      streamRetentionDays: num("retention.stream_days", RETENTION_DEFAULTS.streamRetentionDays),
      streamMaxItems: num("retention.stream_max_items", RETENTION_DEFAULTS.streamMaxItems),
      batchSize: num("retention.batch_size", RETENTION_DEFAULTS.batchSize),
      eventsRetentionDays: num("retention.events_days", RETENTION_DEFAULTS.eventsRetentionDays),
      closedContentDays: num("retention.closed_content_days", RETENTION_DEFAULTS.closedContentDays),
      closedMetadataDays: num("retention.closed_metadata_days", RETENTION_DEFAULTS.closedMetadataDays),
      execRunEventsRetentionDays: num("retention.exec_run_events_days", RETENTION_DEFAULTS.execRunEventsRetentionDays),
      sendLogTextDays,
      ...(ledger() ? { erasureLedgerPath: ledger() } : {}),
    }).then((summary) => {
      const line = sendLogRetentionLine(summary, sendLogTextDays);
      if (line) console.log(line);
    }).catch((err: unknown) => {
      console.error(`[queue-retention] sweep error: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  runOnce(); // boot sweep (fire-and-forget)
  const DAILY_MS = 24 * 60 * 60 * 1000;
  return setInterval(runOnce, DAILY_MS);
}

/** S02 (OPR.0.5.5.2) — start the STANDING STUCK SWEEP: both halves of "is anything
 *  silently stuck" (claimed-never-closed; sender-believed-delivered-never-woken) plus the
 *  unclaimed-obligation net and the dangling-closure custody class, on the config-keyed
 *  cadence (`queue.stuck_sweep_interval_seconds`). Findings route as durable rows to the
 *  owning seats; a clean sweep records only the healthz heartbeat; a failing sweep is loud
 *  on that surface and the log, never a silent skip. Boot sweep + re-armed timeout (so
 *  config flips apply to the next pass without a restart). Returns a handle with `stop()`
 *  (cleared on shutdown), or null when the queue repository is absent. */
export function startStuckSweepScheduler(deps: {
  rigRepo: { db: import("better-sqlite3").Database };
  queueRepo?: import("./domain/queue-repository.js").QueueRepository;
  stuckSweepStatus?: import("./domain/queue-stuck-sweep.js").StuckSweepStatus;
  /** #331: a finding names the seat's latest context sample from here. */
  contextUsageStore?: import("./domain/context-usage-store.js").ContextUsageStore;
  /** A seat signed out of its provider gets no finding of its own (seatSignedOut). */
  agentActivityStore?: Pick<import("./domain/agent-activity-store.js").AgentActivityStore, "latestUnsupersededProviderFailure">;
  /** How the check of `host:` blockers reaches other hosts (set by createApp; absent: the registry and global fetch). */
  remoteHostReads?: RemoteHostReads;
}): { stop(): void } | null {
  const queueRepo = deps.queueRepo;
  if (!queueRepo) return null;
  const status = createStuckSweepStatus();
  deps.stuckSweepStatus = status; // healthz reads this snapshot
  const db = deps.rigRepo.db;
  // #331: a finding names what's already known about its seat: held messages and the latest context sample.
  const seatEvidence = seatEvidenceReader(db, deps.contextUsageStore);
  // A pass yields the event loop, so a tick could start a second pass over the first one (a pass longer than the
  // interval): one pass at a time, and a tick that finds one still running is skipped.
  let runningSince: string | null = null;
  let skipped = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  // The check of rows waiting on another host's item runs on the same tick, with its own one-at-a-time flag: a slow host
  // never holds back the local sweep, and a long local sweep never holds back the check.
  let remoteRunningSince: string | null = null;
  const runRemoteOnce = (): void => {
    if (remoteRunningSince) return;
    remoteRunningSince = new Date().toISOString();
    void Promise.resolve(runRemoteBlockerPass({ repo: queueRepo, loadRegistry: loadHostRegistry, ...deps.remoteHostReads })).catch((err: unknown) => {
      console.error(`[remote-blocker] pass error: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => { remoteRunningSince = null; });
  };
  const runOnce = (): void => {
    if (stopped) return;
    timer = setTimeout(runOnce, resolveStuckSweepIntervalSeconds() * 1000);
    runRemoteOnce();
    if (runningSince) {
      // Never silent: a pass that hangs (an awaited send that never settles) shows up here on every tick.
      skipped++;
      status.pass({ runningSince, skippedTicks: skipped });
      console.error(`[stuck-sweep] tick skipped: the pass started at ${runningSince} is still running (${skipped} tick(s) skipped)`);
      return;
    }
    runningSince = new Date().toISOString();
    skipped = 0;
    status.pass({ runningSince, skippedTicks: 0 });
    // runStuckSweep never throws (failure is recorded loudly on the status surface);
    // the catch is the never-crash-the-daemon belt for the promise chain itself.
    void runStuckSweep({ db, queueRepo, status, seatEvidence, seatSignedOut: (session) => seatSignedOut(deps.agentActivityStore, session) }).catch((err: unknown) => {
      console.error(`[stuck-sweep] scheduler error: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => { runningSince = null; status.pass({ runningSince: null, skippedTicks: skipped }); });
  };
  runOnce(); // boot sweep (fire-and-forget); re-arms at the top of each tick
  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/** S01 (OPR.0.5.5.1) — start the WAKE-OR-ESCALATE ladder: batons whose wake failed retry
 *  on the config-keyed cadence up to the cap, then escalate through recorded rungs
 *  (destination's orchestrator — aggregated per destination — then the operator surface).
 *  Ladder state derives entirely from the row's transitions, so a daemon restart resumes
 *  every ladder at its exact position with no recovery step. Returns the scheduler
 *  (stopped on shutdown), or null when the queue repository is absent. */
export function startWakeLadderScheduler(deps: {
  rigRepo: { db: import("better-sqlite3").Database };
  queueRepo?: import("./domain/queue-repository.js").QueueRepository;
  wakeLadderStatus?: import("./domain/queue-wake-ladder.js").WakeLadderStatus;
  providerService?: Pick<ProviderService, "getReadModel">;
  usageLimitJitterSeconds?: number;
  seatActivityService?: Pick<import("./domain/seat-activity-service.js").SeatActivityService, "getSeatState">
    & Partial<Pick<import("./domain/seat-activity-service.js").SeatActivityService, "codexPermissionState">>;
  seatStructuralActivityService?: Pick<import("./domain/seat-structural-activity-service.js").SeatStructuralActivityService, "getStructuralActivity">;
  agentActivityStore?: Pick<import("./domain/agent-activity-store.js").AgentActivityStore, "getLatestForNode">
    & Partial<Pick<import("./domain/agent-activity-store.js").AgentActivityStore, "findPermissionPromptStart">>;
  tmuxAdapter?: Pick<import("./adapters/tmux.js").TmuxAdapter, "listPanes" | "readAllPaneProcesses" | "capturePaneScreen" | "getPanePid">;
  gatewaySubsystem?: { status?: () => { state?: unknown }; dispatch: (op: string, entityBindingRef: string, payload: unknown, opts?: { decisionId?: string }) => import("./domain/gateway/dispatcher.js").DispatchResult };
}): WakeLadderScheduler | null {
  const queueRepo = deps.queueRepo;
  if (!queueRepo) return null;
  const status = createWakeLadderStatus();
  deps.wakeLadderStatus = status; // healthz reads this snapshot
  const db = deps.rigRepo.db;
  // OPR.0.5.6.1 (R2/R1 B-2): the PRODUCTION operator rung dispatches through the
  // engine — the port is built from the live gateway subsystem, which exists by
  // the time the scheduler starts (post-bind). Absence (a gateway-less daemon
  // variant) keeps the honest unwired floor, never a silent green.
  const deliveryEngine = deps.gatewaySubsystem
    ? makeOperatorDeliveryEngine({
        home: OPENRIG_HOME,
        queueRepo,
        gatewayState: () => String(deps.gatewaySubsystem?.status?.().state ?? "unavailable"),
        dispatch: (op, ref, payload, opts) => deps.gatewaySubsystem!.dispatch(op, ref, payload, opts),
      })
    : undefined;
  const scheduler = new WakeLadderScheduler({
    runTick: () => runWakeLadderTick({
      db,
      queueRepo,
      status,
      ...(deliveryEngine ? { deliveryEngine } : {}),
      ...(deps.tmuxAdapter ? {
        readHookReviews: makeKernelHookReviewReader({ db, tmux: deps.tmuxAdapter }),
        readHookReviewCandidates: () => cachedHookReviewCandidates({ db,
          getSeatState: nodeId => deps.seatActivityService?.getSeatState(nodeId),
          getStructuralActivity: session => deps.seatStructuralActivityService?.getStructuralActivity(session) }),
      } : {}),
      readPermissionPrompts: destination => queueRepo.readPermissionPrompts(destination),
      readPromptState: makePromptStateReader({
        db,
        getSeatState: (nodeId) => deps.seatActivityService?.getSeatState(nodeId),
        getLatestHook: (sessionName, runtime) => deps.agentActivityStore?.getLatestForNode({
          sessionName,
          order: runtime === "claude-code" ? "source" : "arrival",
        }),
        getCodexPermissionState: (nodeId, raisedAt, after) => deps.seatActivityService?.codexPermissionState?.(nodeId, raisedAt, after),
      }),
      readPromptKind: makePromptKindReader({ db, getSeatState: (nodeId) => deps.seatActivityService?.getSeatState(nodeId) }),
      ...(deps.providerService
        ? { getProviderReadModel: () => deps.providerService!.getReadModel() }
        : {}),
      ...(deps.usageLimitJitterSeconds !== undefined
        ? { usageLimitJitterSeconds: deps.usageLimitJitterSeconds }
        : {}),
    }),
    tickIntervalMs: resolveWakeRetryIntervalSeconds() * 1000,
  });
  scheduler.start();
  return scheduler;
}

/** Whether a launchd agent runs this entry (DAEMON_SUPERVISOR_ENV), read once by startServer. */
let underLaunchd = false;

/** A listener that fails to bind ends the process cleanly: one `OPENRIG_LISTEN_FAILED` line and the distinct exit
 *  code, without the shutdown, so it writes no shutdown receipt and records no stop. In a multi-bind, a listener
 *  that came up first may have started the monitors; the exit ends them, as the unhandled error did before. Once a
 *  listener is up, its later server errors keep their usual path. Under launchd the code is 0: its KeepAlive restarts
 *  every other status, and a failed bind needs a look before another start. */
function exitListenFailed(code: string, host: string, port: number, guidance: string): never {
  const address = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
  // Synchronous: the process exits next, and a supervisor's stderr can be an asynchronous pipe.
  try {
    fs.writeSync(2, `OPENRIG_LISTEN_FAILED ${code} ${address} ${guidance}\n`);
    // launchd names the job in its environment (XPC_SERVICE_NAME), so the line can give the exact command.
    if (underLaunchd) fs.writeSync(2, `[openrig] Exiting 0, not ${DAEMON_LISTEN_FAILED_EXIT_CODE}: launchd starts this agent again after any other exit status. `
      + `Once the port is free, start it again with: launchctl kickstart gui/${process.getuid?.() ?? "$(id -u)"}/${process.env.XPC_SERVICE_NAME || "<its label>"}\n`);
  } catch { /* the exit code still says it */ }
  process.exit(underLaunchd ? 0 : DAEMON_LISTEN_FAILED_EXIT_CODE);
}

function exitOnListenFailure(server: ServerType, host: string, port: number, portHint: boolean): void {
  const onError = (error: NodeJS.ErrnoException): void => {
    const code = error.code ?? "UNKNOWN";
    exitListenFailed(code, host, port, code === "EADDRINUSE" && portHint ? occupiedPortGuidance(port) : error.message);
  };
  server.once("error", onError);
  server.once("listening", () => server.off("error", onError));
}

/** `asEntry`: this process is the daemon entry itself, run by `rig daemon start` or by a supervisor (#4101). It then
 *  checks its port before it opens the database, and, unless its launcher publishes daemon.json, publishes its own
 *  once every listener is up. A caller that imports startServer keeps its own record. */
export async function startServer(port?: number, options: { asEntry?: boolean } = {}) {
  const launcherPublishes = process.env[DAEMON_STATE_BY_LAUNCHER_ENV] === "1";
  underLaunchd = options.asEntry === true && process.env[DAEMON_SUPERVISOR_ENV] === "launchd";
  // Seats start from this daemon's environment; a daemon one of them runs must not read this launcher's or supervisor's marker.
  delete process.env[DAEMON_STATE_BY_LAUNCHER_ENV];
  delete process.env[DAEMON_SUPERVISOR_ENV];
  const p = port ?? parseInt(readOpenRigEnv("OPENRIG_PORT", "RIGGED_PORT") ?? "7433", 10);
  const guestPort = process.env.OPENRIG_GUEST_ACTIVITY_PORT ? Number(process.env.OPENRIG_GUEST_ACTIVITY_PORT) : undefined;
  if (guestPort !== undefined && (!Number.isInteger(guestPort) || guestPort < 1 || guestPort > 65535 || guestPort === p))
    throw new Error("OPENRIG_GUEST_ACTIVITY_PORT must be a distinct valid listener port");
  // D15 — anchor the default db under OPENRIG_HOME, never a bare CWD-relative
  // filename (which could open the shared fleet db). Explicit OPENRIG_DB wins.
  const dbPath = resolveDaemonDbPath(readOpenRigEnv("OPENRIG_DB", "RIGGED_DB"), OPENRIG_HOME);
  const instanceConfig = new SettingsStore().resolveConfig();
  const initialization = ensureOpenRigInstance({
    home: OPENRIG_HOME,
    workspaceRoot: instanceConfig.workspaceRoot,
    contextRoot: instanceConfig.contextRoot,
    skillsRoot: instanceConfig.skillsRoot,
    topologyRoot: instanceConfig.topologyRoot,
  });
  if (!initialization.ok) {
    throw new Error(`OpenRig instance initialization blocked: ${formatInstanceInitializationConflicts(initialization)}`);
  }
  if (initialization.workspaceExistingProject) {
    console.log(`[openrig] workspace.root holds a project of its own (${initialization.workspaceExistingProject}); `
      + "OpenRig left it as it is and reads that project's own id.");
  }

  // bug-fix slice auth-bearer-tailscale-trust: distinguish "explicit
  // operator opt-in" from "default" by treating an undefined env as
  // default. When explicit, the operator takes responsibility (and the
  // bearer invariant applies to their chosen host). When default, the
  // daemon always binds loopback and ALSO binds the active tailscale
  // interface (if present) — both accepted paths in the invariant.
  // OPR.0.5.5.20 — bind intent rides ONLY the dedicated OPENRIG_BIND_HOST surface.
  // The overloaded routing env (OPENRIG_HOST/RIGGED_HOST) is observed for the
  // provenance line below and NEVER selects the bind branch: a managed environment's
  // injected endpoint is byte-indistinguishable from opt-in, and the parent daemon
  // silently lost its Tailscale listener to exactly that (operator baton).
  // The auth-bearer-tailscale-trust ruling rides the new
  // surface unchanged.
  const bindPlan = resolveBindPlan({
    bindHostEnv: process.env.OPENRIG_BIND_HOST,
    routingHostEnv: readOpenRigEnv("OPENRIG_HOST", "RIGGED_HOST"),
    tailscaleIp: detectTailscaleInterface(),
  });
  if (bindPlan.ignoredRoutingHost) {
    console.error(
      `[bind-provenance] OPENRIG_HOST=${bindPlan.ignoredRoutingHost} is ROUTING env and was ignored for bind policy — ` +
      `binding default ${bindPlan.hosts.join(" + ")}. Declare bind intent via --host, the daemon.host config key (file), or OPENRIG_BIND_HOST.`,
    );
  }
  const explicitHost = bindPlan.mode === "explicit" ? bindPlan.hosts[0] : undefined;
  // PL-005 Phase B: bearer token for Mission Control write verbs.
  // No legacy alias (this env var is new in Phase B).
  const bearerToken = process.env.OPENRIG_AUTH_BEARER_TOKEN ?? null;

  let bindHosts: string[];
  if (explicitHost) {
    // Operator opt-in path — invariant enforces bearer requirement for
    // genuinely public/LAN binds; loopback/tailscale binds short-circuit.
    await assertBindAuthInvariant({ host: explicitHost, bearerToken });
    bindHosts = [explicitHost];
  } else {
    // Default path — the plan already computed loopback + tailscale-when-active.
    bindHosts = bindPlan.hosts;
  }
  // Without its own token, the terminal check uses the operator token on an explicit bind outside loopback and tailnet.
  // `bearer.checks` says which, with no token, for this daemon's record (#4181).
  const bearer = await resolveBearerChecks(process.env, explicitHost);
  const guestHost = process.env.OPENRIG_GUEST_ACTIVITY_HOST ?? "127.0.0.1";
  // A port another process holds, on any listener this entry opens, ends this start here, as `rig daemon start` ends it
  // before spawning: the same line and exit 69, so a supervisor doesn't restart into it, and no database is opened or
  // seat started first.
  if (options.asEntry) {
    for (const endpoint of entryListenEndpoints(bindHosts, p, guestPort === undefined ? undefined : { host: guestHost, port: guestPort })) {
      if (!(await listenerPortHeld(endpoint.host, endpoint.port))) continue;
      exitListenFailed("EADDRINUSE", endpoint.host, endpoint.port, endpoint.guest
        ? `Address already in use (EADDRINUSE) on OPENRIG_GUEST_ACTIVITY_PORT ${endpoint.port}. Inspect the listener, or set another port.`
        : occupiedPortGuidance(endpoint.port));
    }
  }
  const publishOwnState = (boundPort: number): void => {
    if (!options.asEntry || launcherPublishes) return;
    try {
      const namespace = ownPidNamespace();
      const record = {
        pid: process.pid, port: boundPort, host: explicitHost ?? "127.0.0.1", db: dbPath, startedAt: new Date().toISOString(),
        ...(namespace ? { pidNamespace: namespace } : {}), bearerChecks: bearer.checks,
      };
      const outcome = publishDaemonState(OPENRIG_HOME, record);
      if (outcome.published) {
        // Only this entry's publication belongs to it, and only a clean exit ends it (see removeOwnDaemonState).
        const published = JSON.stringify(record, null, 2);
        process.once("exit", (code) => {
          try { removeOwnDaemonState(OPENRIG_HOME, published, code); }
          catch (error) { console.error("[openrig] daemon.json cleanup failed:", error instanceof Error ? error.message : String(error)); }
        });
      }
      console.log(outcome.published
        ? `[openrig] daemon.json published for pid ${process.pid} on port ${boundPort}${outcome.replacedPid !== undefined ? `, replacing one left by pid ${outcome.replacedPid}` : ""}.`
        : `[openrig] daemon.json not published: ${outcome.reason}. rig status and rig daemon stop read that record.`);
    } catch (error) {
      console.error(`[openrig] daemon.json not published: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const listenerUp = listenerTally(bindHosts, publishOwnState);

  // The fresh-DB Codex probe runs inside createDaemon, before the shutdown handlers below exist.
  const disarmStartupSignals = endProbeGroupsOnStartupSignal();
  const { app, contextMonitor, deps, eventLoopMonitor, injectWebSocket, closeWebSocketConnections, closeTerminalSessions, wakeRecovery, walCheckpointer, providerCredentialNames } = await createDaemon({
    dbPath,
    guestActivityPort: guestPort,
    bearerToken: bearer.operatorToken,
    terminalBearerToken: bearer.terminalToken,
    // S20 — the effective bind plan rides the health surface so adoption gates verify
    // listeners from BINDING EVIDENCE (probe each host) instead of config echo.
    bindPlan,
  });

  let lifecycleReady = process.platform !== "win32";
  deps.startupReady = () => lifecycleReady;
  // The key this daemon carries an agent's app requests to its Studio with: one per daemon process, in memory only, given to Studio at start.
  deps.studioDaemonKey = randomBytes(32).toString("base64url");

  // Multi-bind via N serve() instances sharing the same Hono app.
  // Hono's serve() targets a single host:port; for multi-bind we spawn
  // one per host. The contextMonitor + watchdog scheduler only start
  // once after the first successful bind callback fires.
  const studioAbort = new AbortController();
  let studioRuntime: StudioRuntime | undefined;
  let studioStarting: Promise<void> | undefined;
  let studioPendingCleanup: (() => Promise<void>) | undefined;
  let studioStartupInterrupted = false;
  let studioRetry: ReturnType<typeof setTimeout> | undefined;
  let studioRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let studioServeTimer: ReturnType<typeof setInterval> | undefined;
  // The owner's serve config, read through their tailscale CLI (looked for again at each read, so one installed later is
  // found), and the Serve addresses the running Studio was composed with, so a change restarts it with the new list.
  const studioServe = serveWatch({ previewPorts: () => previewOriginPorts(path.join(process.env.OPENRIG_STUDIO_DIR || path.join(OPENRIG_HOME, "studio"), "data", "studio-ui", "preview-origins.json")), findTailscale: () => tailscaleCli(() => {
    try { return launchExecutable("tailscale", process.env.PATH ?? "", process.cwd()); } catch { return ""; }
  }) });
  deps.studioServeConfig = () => studioServe.serveConfig();
  let studioServed: ServedOrigins = NO_SERVED_ORIGINS;
  deps.studioServed = () => studioServed;
  let studioUnsubscribe: (() => void) | undefined;
  let studioEndpoint: { host: string; port: number } | undefined;
  let studioIdentity = "";
  let studioFilesConfigStamp = "";
  let studioSeedRoots: Record<string, string> = {};
  // The owner.timeZone Studio was last given (ui.timezone); settings that can't be read on a refresh keep it.
  let studioOwnerZone: string | undefined;
  let studioUiCapabilityList: string[] = [];
  let studioRestartDelay = 1_000;
  let studioReadyAt = 0;
  // A rollback stays news until Studio is ready: a retry after it finds nothing to roll back and would drop it.
  const withStudioNotice = keepStudioNotice();
  let studioRepairing = false;
  /** When the current Studio start began: a turn-on's report on an app counts only if the runtime wrote it since (runtimeReport since). */
  let studioStartedAt = 0;
  let studioRepair = Promise.resolve();
  // Set once the app skills refresh is wired (below): a Studio start that linked a new release runs it when it's ready.
  let refreshAppSkillsAfterStart: () => void = () => {};
  const retryStudio = () => {
    if (studioAbort.signal.aborted || studioRepairing || studioRetry || !studioEndpoint) return;
    if (studioReadyAt && Date.now() - studioReadyAt > 60_000) studioRestartDelay = 1_000;
    studioReadyAt = 0; // A healthy interval resets one retry sequence, never every failed replacement.
    studioRetry = setTimeout(() => {
      studioRetry = undefined;
      if (studioEndpoint) startStudio(studioEndpoint.host, studioEndpoint.port);
    }, studioRestartDelay);
    studioRestartDelay = Math.min(30_000, studioRestartDelay * 2);
  };
  let studioLaunched: { mode: "local" | "door"; apps: { version: string | null } } = { mode: "local", apps: { version: null } };
  // The last sign-in refusal logged, so a Studio that stays off for that reason logs it once, not on every retry.
  let studioRefusalLogged: string | undefined;
  let studioPayload: Awaited<ReturnType<typeof packagedStudio>> = null;
  if (deps.webUiEnabled === true) {
    try { studioPayload = await packagedStudio(fileURLToPath(new URL("../assets/studio/", import.meta.url))); }
    catch (error) { deps.studioEntry = { state: "failed" }; console.error("[studio] payload could not load", error); }
  }
  if (studioPayload) deps.studioEntry = { state: "starting" };
  const startStudio = (boundHost: string, daemonPort: number) => {
    const payload = studioPayload;
    if (!payload || studioAbort.signal.aborted || studioStarting) return;
    studioStartedAt = Date.now();
    studioEndpoint = { host: boundHost, port: daemonPort };
    deps.studioEntry = withStudioNotice({ state: "starting" });
    studioStarting = Promise.resolve().then(async () => {
      studioAbort.signal.throwIfAborted();
      await studioRefresh;
      await studioPendingCleanup?.();
      studioPendingCleanup = undefined;
      await studioRuntime?.close();
      studioRuntime = undefined;
      const person = await registerInstallingPerson(OPENRIG_HOME);
      if (person.registered) console.log(`[studio] registered ${person.registered} as this machine's person (owner@external, the default), so the Studio can send`);
      if (person.error) console.warn("[studio] couldn't register the installing person", person.error);
      const identity = localStudioIdentity(deps.rigRepo, OPENRIG_HOME);
      const teamRoots = teamFolderRoots(deps.rigRepo);
      const zone = studioOwnerTimeZone();
      studioOwnerZone = zone.ok ? zone.zone : undefined;
      studioIdentity = JSON.stringify({ identity, teamRoots, ownerTimeZone: studioOwnerZone });
      studioUiCapabilityList = await studioUiCapabilities(payload.uiEntry);
      if (identity.peopleError) console.warn("[studio] registered people unavailable", identity.peopleError);
      const home = os.homedir();
      const executable = (name: string) => {
        try { return launchExecutable(name, process.env.PATH ?? "", process.cwd()); }
        catch { return ""; }
      };
      // An agent CLI for Sign in: where PATH finds it, or else the absolute place it would be installed, so Sign in says that
      // one CLI isn't installed and the others still work (an empty path would turn every sign-in off). Read at daemon start.
      const program = (name: string) => executable(name) || path.join(home, ".local", "bin", name);
      const studioDir = process.env.OPENRIG_STUDIO_DIR || path.join(OPENRIG_HOME, "studio");
      const mediaRoot = path.join(studioDir, "data", "media");
      await fs.promises.mkdir(mediaRoot, { recursive: true });
      const signInBox = `core-${createHash("sha256").update(OPENRIG_HOME).digest("hex").slice(0, 20)}`;
      // A configured studio.environment_file (read and checked at every Studio start) puts its door in front of this Studio. One that
      // can't be read or fails a check keeps Studio off with the reason (StudioStaysOff); fixing or unsetting it starts Studio on the
      // next retry. Unset: the local owner's Studio, exactly as before.
      const environmentPath = String(new SettingsStore().resolveOne("studio.environment_file").value ?? "").trim();
      const environmentFile = environmentPath ? await readStudioEnvironment(environmentPath) : undefined;
      const connectHost = boundHost === "0.0.0.0" ? "127.0.0.1" : boundHost === "::" ? "::1" : boundHost;
      studioSeedRoots = { project: instanceConfig.workspaceRoot, media: mediaRoot };
      return startManagedStudio({
        // A serve config that can't be read starts Studio on loopback and is reported; the check below adds Serve once it reads.
        servedOrigins: (uiPort) => studioServe.start(uiPort),
        payload, studioDir, daemonUrl: `http://${formatDaemonHostForUrl(connectHost)}:${daemonPort}`,
        // A NEW Studio's writing folder, beside media (Writing in 0.8.0); an existing Studio keeps its roots.
        writingRoot: path.join(studioDir, "data", "writing"),
        // Studio uses this daemon's home, never one it works out again from HOME: a second daemon can't steer it at another home.
        coreVersion: getDaemonVersion(), environment: { ...process.env, OPENRIG_HOME },
        // Vendored at startup, before this; Studio's host registers the Press duties with this copy's digests skill.
        corePluginDir: vendoredCorePluginDir(),
        // Studio's header names the machine: the configured host.name, else the host's short name.
        // Read at every Studio start; studio-ui.json is generated, so this is where the Press is turned off for good.
        pressEnabled: new SettingsStore().resolveOne("press.enabled").value !== false,
        workspaceName: (getSelfHostIdSource() === "named" && getSelfHostId()) || os.hostname().split(".")[0] || os.hostname(),
        ownerName: os.userInfo().username, ...identity,
        // The person's day for Studio and the Press: a configured ui.timezone, as owner.timeZone (the identity refresh keeps it current).
        ownerTimeZone: studioOwnerZone,
        // The same tokens this daemon's bearer checks compare against (#4181).
        roots: studioSeedRoots,
        // A team's result in a folder the owner chose opens from the conversation and Files. The local owner's Studio only.
        // The folders the person's teams work in, door or not; the identity refresh keeps them current. Never the owner's
        // home folder by itself.
        teamRoots,
        bearerToken: bearer.operatorToken, terminalBearerToken: bearer.terminalToken, daemonKey: deps.studioDaemonKey,
        signIn: {
          home: path.join(studioDir, "data/signin"), box: signInBox, agentHome: home,
          codexHome: process.env.CODEX_HOME || path.join(home, ".codex"),
          // Sign in logs Claude in the way the seats run it: with Core's CLAUDE_CONFIG_DIR when Core has one (startup.ts gives
          // the seats the same), or with Claude's default home.
          claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
          ...(process.env.CLAUDE_CONFIG_DIR ? {} : { claudeAgentsEnv: "default" as const }),
          claude: program("claude"), codex: program("codex"),
          // The provider credentials Core passes to seats, by name, as resolved at daemon start.
          agentEnvTokens: providerCredentialNames,
          // GitHub and Vercel sign-in: the CLIs and the folders they read; the owner's own values in Core's environment win.
          gh: process.env.SIGNIN_GH || program("gh"), vercel: process.env.SIGNIN_VERCEL || program("vercel"),
          ghConfigDir: process.env.SIGNIN_GH_CONFIG_DIR || ghConfigDir(process.env, home),
          vercelDir: process.env.SIGNIN_VERCEL_DIR || vercelGlobalDir(process.env, home),
          // Sign in owns a dedicated -L server; it never uses the agents' tmux server.
          tmuxSocket: `openrig-signin-${signInBox}`,
          ...(process.env.TMUX_TMPDIR ? { tmuxTmpDir: process.env.TMUX_TMPDIR } : {}),
        },
        ...(environmentFile ? { environmentFile } : {}),
        signal: studioAbort.signal,
        onError: error => {
          deps.studioEntry = withStudioNotice({ state: "failed" });
          console.error("[studio]", error);
          retryStudio();
        },
      });
    }).then(runtime => {
      studioRuntime = runtime;
      studioServed = runtime.served ?? NO_SERVED_ORIGINS;
      studioReadyAt = Date.now();
      // The mode and the Apps version this start launched.
      studioLaunched = { mode: runtime.door ? "door" : "local", apps: { version: runtime.apps?.version ?? null } };
      studioRefusalLogged = undefined;
      const entry = withStudioNotice(studioReadyEntry(runtime.uiUrl, studioLaunched), runtime);
      if (!studioAbort.signal.aborted) deps.studioEntry = entry;
      // A start can link a new release, which moves a shipped app's skill: its agent gets that one now, not at its next launch.
      refreshAppSkillsAfterStart();
      // Its saved address was taken, so Studio came up on another: the kernel's operator tells the person once.
      if (runtime.movedFrom !== undefined && deps.queueRepo) {
        const queue = deps.queueRepo;
        let operatorExists = false;
        try { operatorExists = !!deps.rigRepo.db.prepare("SELECT 1 FROM sessions WHERE session_name = 'operator-agent@kernel' LIMIT 1").get(); } catch { /* no kernel */ }
        void import("./domain/operator-guidance-notice.js").then(({ noticeStudioMoved }) => noticeStudioMoved({
          url: runtime.uiUrl, operatorExists, create: (row) => queue.create(row),
        })).then(outcome => { if (outcome !== "skipped") console.log(`[studio] moved notice: ${outcome}`); }).catch(() => { /* never affects the start */ });
      }
    }).catch(error => {
      if (error instanceof StudioCleanupPending) studioPendingCleanup = error.cleanup;
      studioStartupInterrupted = studioAbort.signal.aborted;
      // The person sees what Core already changed, the workspace's real reason and its fix, not only "see the daemon log".
      deps.studioEntry = withStudioNotice(error instanceof StudioWorkspaceNotReady
        ? { state: "failed", reason: error.reason, ...(error.command ? { command: error.command } : {}) }
        // Admission the person set up that can't be honoured (a bad environment file, its port taken, SDK server hooks): Studio stays
        // off, with what to change.
        : error instanceof StudioStaysOff ? { state: "failed", reason: error.message, ...(error.command ? { command: error.command } : {}) }
        : { state: "failed" }, error);
      if (!studioAbort.signal.aborted) {
        // A sign-in refusal is retried (so fixing the setting starts Studio) but logged once until its reason changes.
        const refusal = error instanceof StudioStaysOff ? error.message : undefined;
        if (!refusal || refusal !== studioRefusalLogged) console.error("[studio]", refusal ?? error);
        studioRefusalLogged = refusal;
        retryStudio();
      }
    }).finally(() => { studioStarting = undefined; });
  };
  let studioRefresh: Promise<void> | undefined;
  const refreshStudioIdentity = () => {
    if (studioAbort.signal.aborted || studioRepairing || !studioRuntime || studioStarting || studioRefresh || deps.studioEntry?.state !== "ready") return;
    studioRefresh = Promise.resolve().then(async () => {
      const identity = localStudioIdentity(deps.rigRepo, OPENRIG_HOME);
      const teamRoots = teamFolderRoots(deps.rigRepo);
      // A ui.timezone change reaches a running Studio here, like a new lead. Settings that can't be read keep the zone it has.
      const zone = studioOwnerTimeZone();
      const ownerTimeZone = zone.ok ? zone.zone : studioOwnerZone;
      const next = JSON.stringify({ identity, teamRoots, ownerTimeZone });
      const studioDir = process.env.OPENRIG_STUDIO_DIR || path.join(OPENRIG_HOME, "studio");
      const studioJson = path.join(studioDir, "studio.json");
      let stamp: string;
      try { stamp = configFileStamp(studioJson); } catch { stamp = "unreadable"; }
      if (next === studioIdentity && stamp === studioFilesConfigStamp) return;
      if (identity.peopleError) console.warn("[studio] registered people unavailable", identity.peopleError);
      const oldNotice = deps.studioEntry?.notice;
      const file = path.join(studioDir, ".runtime/core/studio-ui.json");
      const previous = JSON.parse(await fs.promises.readFile(file, "utf8"));
      const config = { ...previous };
      let filesNotice: string | undefined;
      let validFilesSetting = false;
      // Discovery keeps the normal roots. Only Files operations use the restricted selection. A malformed switch keeps the
      // running discovery and Files maps together, so the same name cannot point to different folders.
      try {
        const configured = z.object({ roots: z.record(z.string(), z.string()).optional(), autoTeamRoots: z.unknown().optional() })
          .parse(JSON.parse(await fs.promises.readFile(studioJson, "utf8")));
        const setting = studioAutoTeamRoots(configured.autoTeamRoots);
        if (!setting.ok) {
          filesNotice = setting.notice;
          console.warn("[studio]", filesNotice);
        } else {
          validFilesSetting = true;
          if (!setting.value) {
            config.filesRoots = configured.roots ?? {};
          } else delete config.filesRoots;
          config.roots = studioFilesRoots(configured.roots ?? studioSeedRoots, teamRoots);
        }
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") validFilesSetting = true;
        else {
          filesNotice = STUDIO_FILES_SETTING_NOTICE;
          console.warn("[studio]", filesNotice);
          stamp = ""; // A failed read must retry even if the file's stamp stays unchanged.
        }
      }
      delete config.lead; delete config.customer;
      Object.assign(config, { owner: studioOwner(identity.ownerName ?? os.userInfo().username, ownerTimeZone), agentRigs: "all" },
        identity.lead ? { lead: identity.lead } : {}, identity.customer ? { customer: identity.customer } : {});
      const change = studioUiConfigChange(previous, config, studioUiCapabilityList);
      if (change !== "none") await writeStudioUiConfig(file, config);
      // A UI that re-reads its identity from the file keeps running and keeps serving what it is in the middle of.
      if (change === "restart") {
        deps.studioEntry = { state: "starting" };
        await studioRuntime!.restartUi();
        // The same start's mode and Apps: a UI restart changes neither (a door reads them on every ready entry).
        if (!studioAbort.signal.aborted) deps.studioEntry = studioReadyEntry(studioRuntime!.uiUrl, studioLaunched);
      }
      studioIdentity = next;
      studioFilesConfigStamp = stamp;
      studioOwnerZone = ownerTimeZone;
      if (deps.studioEntry?.state === "ready") {
        const kept = validFilesSetting || filesNotice ? oldNotice?.replace(STUDIO_FILES_SETTING_NOTICE, "").trim() : oldNotice;
        const notice = [kept, filesNotice].filter(Boolean).join(" ") || undefined;
        const { notice: _previousNotice, ...entry } = deps.studioEntry;
        if (notice !== deps.studioEntry.notice) deps.studioEntry = { ...entry, ...(notice ? { notice } : {}) };
      }
    }).catch(error => {
      deps.studioEntry = { state: "failed" };
      console.error("[studio] identity refresh", error);
      retryStudio();
    }).finally(() => { studioRefresh = undefined; });
  };
  if (studioPayload) {
    deps.disableStudioExtension = (kind, id) => {
      // Join existing lifecycle work; the SDK still owns apply, its checkpoint and relinking.
      const operation = studioRepair.then(async () => {
        studioAbort.signal.throwIfAborted();
        const workspace = process.env.OPENRIG_STUDIO_DIR || path.join(OPENRIG_HOME, "studio");
        const family = kind === "app" ? "apps" : "providers";
        const source = path.join(workspace, "extensions", family, id);
        await fs.promises.lstat(source); // A miss leaves the running Studio alone.
        if (!studioEndpoint) throw new Error("Studio has no bound Core endpoint yet.");
        studioRepairing = true;
        if (studioRetry) { clearTimeout(studioRetry); studioRetry = undefined; }
        try {
          await studioStarting;
          await studioRefresh;
          studioAbort.signal.throwIfAborted();
          await studioPendingCleanup?.();
          studioPendingCleanup = undefined;
          deps.studioEntry = withStudioNotice({ state: "starting" });
          await studioRuntime?.close();
          studioRuntime = undefined;
          const archiveRoot = path.join(workspace, "data", "disabled-extensions", family);
          await fs.promises.mkdir(archiveRoot, { recursive: true });
          const archive = await fs.promises.mkdtemp(path.join(archiveRoot, "disabled-"));
          const archived = path.join(archive, id);
          await fs.promises.rename(source, archived);
          startStudio(studioEndpoint.host, studioEndpoint.port);
          await studioStarting;
          const url = deps.studioEntry?.url;
          return { archived, ready: typeof url === "string", ...(url ? { url } : {}) };
        } catch (error) {
          deps.studioEntry = withStudioNotice({ state: "failed" });
          throw error;
        } finally {
          studioRepairing = false;
          if (!deps.studioEntry?.url) retryStudio();
        }
      });
      // A failed request is reported to its caller; it never poisons later repair or shutdown.
      studioRepair = operation.then(() => {}, () => {});
      return operation;
    };
    // Add an app (studio-install-app.ts): the Studio's own SDK installer, then the runtime's report on it. No restart: the running SDK
    // picks the new registration up. It waits behind any repair already under way, as a disable does.
    deps.installStudioApp = (source, opts) => {
      const operation = studioRepair.then(() => {
        studioAbort.signal.throwIfAborted();
        const workspace = process.env.OPENRIG_STUDIO_DIR || path.join(OPENRIG_HOME, "studio");
        return installStudioApp({ workspace, source, ...(opts?.provider ? { provider: opts.provider } : {}), ...(opts?.replace ? { replace: true } : {}) });
      });
      studioRepair = operation.then(() => {}, () => {});
      void operation.then(() => refreshAppSkills(), () => {});   // a replaced app's skill is the new one on its agent
      return operation;
    };
    // Turn on an app the Studio ships (studio-enable-app.ts): checked at once (a refusal changes nothing), then, behind any repair as a
    // disable is, the Studio is stopped, studio.json gets it in apps and profileKeep, and the Studio starts again, as disableStudioExtension
    // above restarts it. An app that brings a provider can only be activated by a Studio start. The answer is the runtime's report on it.
    const studioWorkspace = () => process.env.OPENRIG_STUDIO_DIR || path.join(OPENRIG_HOME, "studio");
    deps.shippedStudioApps = () => shippedStudioApps(studioWorkspace());
    // An installed app's own skills (the app skills contract), read from the workspace as it is now: an update or a new release reads anew.
    deps.appSkills = (appId) => appSkillsOf(studioWorkspace(), appId);
    // Each app's agent gets the app's skills as they are now: at the daemon's start, and after an app is added or turned on (an update
    // replaces the app's folder, a new release moves a shipped one). Never in the way of the answer; a failure is logged.
    const refreshAppSkills = () => refreshAppAgentsQuietly(() => appAgentDepsOf({ db: deps.rigRepo.db, appSkills: deps.appSkills!, sessionRegistry: deps.sessionRegistry,
      ...(deps.settingsStore ? { settingsStore: deps.settingsStore } : {}), ...(deps.sessionTransport ? { sessionTransport: deps.sessionTransport as never } : {}) }),
      (message) => console.warn(message));
    refreshAppSkillsAfterStart = () => { void refreshAppSkills(); };
    setTimeout(() => { void refreshAppSkills(); }, 0);
    deps.enableStudioApp = async (id) => {
      const workspace = studioWorkspace(), app = shippedStudioApp(workspace, id);
      // Only a report the current Studio wrote counts (since its start began, by default): a repeat ask never takes a previous
      // runtime's "active". A failed Studio can't write one: Core's known failure wins, before the runtime is asked and after (a helper
      // that exits while it's polled), in curated words (the raw error is in the log).
      const report = (waitMs: number, since = studioStartedAt) => reportWhileStudioRuns(() => deps.studioEntry,
        () => runtimeReport({ workspace, id, waitMs, pollMs: 250, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), since }));
      // Studio's address with every answer, so `rig ui enable-app` can give the app's own link.
      const at = () => typeof deps.studioEntry?.url === "string" ? { url: deps.studioEntry.url } : {};
      if (app.on) return { app, done: report(0).then((r) => ({ id, name: app.name, ...r, already: true as const, ...at() })) };
      // Refused before anything is queued or stopped, so a page's ask is never answered "restarting" first: an app whose page isn't in
      // the release, a studio.json a turn-on can't change, and a restart this platform can't confirm.
      checkTurnOn(workspace, id, app.name);
      const done = studioRepair.then(async () => {
        studioAbort.signal.throwIfAborted();
        // Checked again in the queue, before the Studio is stopped: an ask that came twice (the CLI and a page) finds it on and restarts
        // nothing, and a studio.json that can't be changed is refused in plain words with no restart.
        if (shippedStudioApp(workspace, id).on) return { id, name: app.name, ...(await report(0)), already: true as const, ...at() };
        readStudioConfig(workspace);
        if (!studioEndpoint) throw new Error("Studio has no bound Core endpoint yet.");
        // Every open Studio page hears that it's restarting, and why, before it stops (this wait also lets the host's own 202 reach the
        // page that asked).
        await announceTurningOn(app, (event) => deps.eventBus.emit(event), (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        studioAbort.signal.throwIfAborted();
        studioRepairing = true;
        if (studioRetry) { clearTimeout(studioRetry); studioRetry = undefined; }
        try {
          await studioStarting;
          await studioRefresh;
          studioAbort.signal.throwIfAborted();
          await studioPendingCleanup?.();
          studioPendingCleanup = undefined;
          deps.studioEntry = withStudioNotice({ state: "starting" });
          await studioRuntime?.close();
          studioRuntime = undefined;
          turnOnInStudioConfig(workspace, id);
          const restartedAt = Date.now();   // only the restarted runtime's own report counts (runtimeReport since)
          startStudio(studioEndpoint.host, studioEndpoint.port);
          await studioStarting;
          const url = deps.studioEntry?.url;
          return { id, name: app.name, ...(await report(8_000, restartedAt)), ...(typeof url === "string" ? { url } : {}) };
        } catch (error) {
          deps.studioEntry = withStudioNotice({ state: "failed" });
          throw error;
        } finally {
          studioRepairing = false;
          if (!deps.studioEntry?.url) retryStudio();
        }
      });
      studioRepair = done.then(() => {}, () => {});
      void done.then(() => refreshAppSkills(), () => {});   // a turned-on app's skill reaches its agent, if it has one
      return { app, done };
    };
    studioUnsubscribe = deps.eventBus.subscribe(event => {
      if (/^(rig\.|node\.|binding\.)/.test(event.type)) refreshStudioIdentity();
    });
    // Human registration is file-backed and has no topology event.
    studioRefreshTimer = setInterval(refreshStudioIdentity, 10_000);
    studioRefreshTimer.unref();
    // The owner's serve config has no event either. Both the UI and the SDK read their origins at start, so a change
    // restarts Studio through its ordinary start, which composes the new list; old addresses go with it. A config that
    // can't be read keeps what's composed and is reported (serveWatch): unknown is never read as "Serve removed".
    studioServeTimer = setInterval(() => {
      if (studioAbort.signal.aborted || studioRepairing || !studioRuntime || studioStarting || studioRefresh
        || deps.studioEntry?.state !== "ready" || !studioEndpoint) return;
      const uiPort = Number(new URL(studioRuntime.uiUrl).port);
      void studioServe.check(studioServed, uiPort).then((next) => {
        if (!next || !studioRuntime || studioStarting || studioRepairing || studioAbort.signal.aborted || !studioEndpoint) return;
        const shown = (s: ServedOrigins) => [...s.origins, ...Object.values(s.slots ?? {}).flatMap(slot => slot.origins)].join(", ") || "none";
        const funneled = (s: ServedOrigins) => s.funnel ? `${s.funnel.ports.map(p => `${p.origin} (${p.handler} to ${p.target ?? "unknown"})`).join(", ")}, tailscaled ${s.funnel.tailscaleVersion ?? "unknown"}` : "none";
        console.log(`[studio] the Tailscale Serve or Funnel setup in front of Studio or its previews changed (Serve ${shown(studioServed)} to ${shown(next)}; Funnel ${funneled(studioServed)} to ${funneled(next)}); restarting Studio so its UI and SDK use it`);
        startStudio(studioEndpoint.host, studioEndpoint.port);
      }).catch(() => { /* the next check tries again */ });
    }, 30_000);
    studioServeTimer.unref();
  }
  let monitorsStarted = false;
  // On Windows a woken agent reaches the daemon through both its control publication and its HTTP listener, so wake
  // recovery starts once both are up, whichever comes last.
  let windowsControlPublished = false;
  let retentionTimer: ReturnType<typeof setInterval> | null = null;
  let stuckSweepTimer: { stop(): void } | null = null;
  let pollIntervals: { stop(): void } | null = null;
  let wakeLadderScheduler: WakeLadderScheduler | null = null;
  // P7 — lifecycle heartbeat: advance last-seen every tick while running.
  let heartbeat: LifecycleHeartbeat | null = null;
  const servers: ServerType[] = [];
  if (guestPort !== undefined) {
    const guest = createGuestActivityApp(deps);
    const endGuestBind = beginStartupPhase("bind", "guest");
    const guestServer = serve({ fetch: guest.fetch, port: guestPort, hostname: guestHost }, (info) => {
      recordStartupPhase(deps.slowOpRecorder, endGuestBind());
      // Not in /healthz.listeners, so this line is the only place its exposure shows.
      const exposure = exposureLogLine("The guest activity listener", info.address, info.port, networkInterfaces(), "OPENRIG_GUEST_ACTIVITY_HOST");
      if (exposure) console.warn(exposure);
    });
    // The --port remedy names the daemon port, not OPENRIG_GUEST_ACTIVITY_PORT: this line carries the errno message.
    exitOnListenFailure(guestServer, guestHost, guestPort, false);
    trackHttpServerResponses(guestServer);
    servers.push(guestServer);
  }
  // Only the main daemon HTTP servers serve its API. Read the bound sockets, not the startup plan or guest listener.
  const firstDaemonServer = servers.length;
  deps.boundListeners = () => servers.slice(firstDaemonServer).flatMap(server => {
    const address = server.address();
    return address && typeof address !== "string" ? [{ address: address.address, port: address.port }] : [];
  });
  for (const host of bindHosts) {
    const endBind = beginStartupPhase("bind", host === bindHosts[0] ? "primary" : "secondary");
    const srv = serve({ fetch: app.fetch, port: p, hostname: host }, (info) => {
      recordStartupPhase(deps.slowOpRecorder, endBind());
      console.log(`OpenRig daemon listening on http://${host}:${info.port}`);
      // For a daemon a supervisor runs, where nobody runs rig doctor: a public listener is said at bind.
      const exposure = exposureLogLine("The daemon", info.address, info.port, networkInterfaces(),
        "OPENRIG_BIND_HOST where the daemon starts, or daemon.host in OpenRig's config file");
      if (exposure) console.warn(exposure);
      listenerUp(host, info.port);
      if (!monitorsStarted) {
        monitorsStarted = true;
        startStudio(info.address, info.port);
        contextMonitor.start();
        // Recovered queue notifications are seat deliveries: they start once ready. Windows also waits for its control
        // publication (started below after the listeners), which may finish before or after this bind.
        if (process.platform !== "win32" || windowsControlPublished) wakeRecovery.start();
        // PL-004 Phase C: start watchdog scheduler. Joins the supervision
        // tree post-bind so the HTTP surface is ready before the first
        // tick (matches contextMonitor pattern).
        deps.watchdogScheduler?.start();
        deps.seatReaper?.start();
        // #2940: keep_alive seats are watched from here on; boot-time recovery stays with the kernel boot in createDaemon.
        deps.keepAliveSupervisor?.start();
        deps.networkConnector?.start();
        // a machine linked to a home that can't reach it dials that home now (dial-home.json; nothing to do otherwise).
        deps.homeDialer?.start();
        // The fleet inventory export on its own timer: with no enrollment it makes no call.
        deps.fleetInventory?.start();
        // Guarded-delivery restart recovery runs in createDaemon, before the hook bridge's sweep can take a claim.
        // S10 — start the gateway subsystem's NETWORK services (replay, outbound poll,
        // Socket Mode inbound) post-bind, contextMonitor pattern: the composed wire is
        // already active; only its dial-out half waits for the supervision tree.
        deps.gatewaySubsystem?.startServices();
        // Slice 15 — start the seat-activity scheduler (1Hz default).
        // Polls every running tmux-bound seat's window_activity timestamp so
        // PsProjectionService + node-inventory enrichment serve
        // fresh data on each request.
        // 5b82324b — the structural pane-activity cache runs on the same cadence.
        // daemon.seat_poll_interval_ms (OPENRIG_SEAT_POLL_INTERVAL_MS) slows both pollers down (default 1 s,
        // unchanged); read here, then followed live below.
        startSeatPollers(
          { activity: deps.seatActivityService, structural: deps.seatStructuralActivityService },
          deps.rigRepo.db,
        );
        // OPR.0.4.3.19 — start the liveness identity reconciler (5s default).
        // Persists the per-seat pane PID/command verdict so node-inventory
        // gates the running/active projection on verified process identity.
        // daemon.identity_poll_interval_ms (OPENRIG_IDENTITY_POLL_INTERVAL_MS) slows it down (default 5 s,
        // unchanged); read here, then followed live below.
        startIdentityReconciler(deps.seatIdentityReconciler);
        // #4671: a saved change to either poll setting reaches the running pollers within about a second.
        pollIntervals = followPollIntervals({
          seat: [deps.seatActivityService, deps.seatStructuralActivityService].filter((p): p is NonNullable<typeof p> => p !== undefined),
          identity: deps.seatIdentityReconciler ? [deps.seatIdentityReconciler] : [],
        });
        startPeriodicSnapshotScheduler(deps);
        // OPR.0.4.6.FS-1 W2 — boot sweep + daily retention tick (bounded,
        // yields between batches; a sweep failure is logged, never fatal).
        retentionTimer = startQueueRetentionScheduler(deps);
        // S02 — the standing stuck sweep: nobody has to remember to run the verbs.
        stuckSweepTimer = startStuckSweepScheduler(deps);
        // Issue #1856: stream intake for the queue worker.
        deps.streamIntakeCoordinator?.start();
        // S01 — wake-or-escalate on batons: a failed baton wake retries on schedule,
        // then escalates through recorded rungs; never a silent park.
        wakeLadderScheduler = startWakeLadderScheduler(deps);
        // P7 — lifecycle heartbeat (advances last-seen). A write failure logs and
        // continues (the render degrades to an older last-seen honestly); the
        // store guards not-stopped so a tick can never pass stopped_at.
        // #3895: written from a worker connection once it is ready (main thread until then, or if it can't run).
        heartbeat = startLifecycleHeartbeat(
          deps.rigRepo.db,
          (nowIso) => deps.daemonLifecycleStore.recordHeartbeat(nowIso),
          HEARTBEAT_INTERVAL_MS,
        );
      }
    });
    exitOnListenFailure(srv, host, p, true);
    injectWebSocket(srv);
    trackHttpServerResponses(srv, deps.requestPhaseObserver?.observeRequest);
    servers.push(srv);
  }
  // A default bind that found no Tailscale address at start (a daemon an OS manager started at boot, before Tailscale) adds
  // the tailnet listener once one appears, through the same serve() as above, and /healthz's bind then names it. A failure
  // to bind it is logged and tried again; it never ends a daemon that already serves on loopback.
  const tailnetWatch = bindPlan.mode === "default" && !bindPlan.tailscaleDetected ? watchForTailnet({
    detect: detectTailscaleInterface,
    log: (line) => console.warn(line),
    listen: (host) => new Promise<void>((resolve, reject) => {
      const port = deps.boundListeners?.()[0]?.port ?? p;
      const srv = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
        srv.off("error", failed);
        console.log(`OpenRig daemon listening on http://${host}:${info.port} (the tailnet address appeared after the daemon started)`);
        const exposure = exposureLogLine("The daemon", info.address, info.port, networkInterfaces(),
          "OPENRIG_BIND_HOST where the daemon starts, or daemon.host in OpenRig's config file");
        if (exposure) console.warn(exposure);
        bindPlan.hosts.push(host);
        bindPlan.tailscaleDetected = true;
        servers.push(srv);
        resolve();
      });
      const failed = (error: Error) => { srv.close(); reject(error); };
      srv.once("error", failed);
      injectWebSocket(srv);
      trackHttpServerResponses(srv, deps.requestPhaseObserver?.observeRequest);
    }),
  }) : undefined;

  // PL-004 Phase C: graceful shutdown — stop scheduler before process
  // exit so any in-flight policy evaluation completes (or is awaited).
  // Multi-bind: close every serve() instance in parallel.
  deps.healthDiagnosis?.start();
  let closeWindowsControl: (() => Promise<void>) | undefined;
  const shutdown = createDaemonShutdown({
    receiptPath: path.join(OPENRIG_HOME, DAEMON_SHUTDOWN_RECEIPT),
    phases: [
      // First, so no keep_alive relaunch starts while the daemon goes down; a tick in flight gets a short bounded wait.
      // Nothing is written to sessions: seats that survive stay as they are. Queue wake windows stop opening here, at the
      // start, before this phase waits: a request still admitted can't open one during shutdown (#4490).
      ["keep-alive", () => { deps.queueRepo?.beginStoppingWakeWindows(); return deps.keepAliveSupervisor?.stop(); }],
      // While transport still works: let the delivery in flight finish; the rest wait for the next start.
      // Open queue wake windows are cancelled too: their rows stay pending for the next start's recovery. A window's
      // send already under way is awaited, within the same shutdown budget (#4490).
      ["wake-recovery", () => Promise.all([deps.queueRepo?.stopWakeWindows(), wakeRecovery.stop()])],
      ["studio", async () => {
        if (deps.studioEntry) deps.studioEntry = { state: "stopping" };
        studioAbort.abort();
        if (studioRetry) clearTimeout(studioRetry);
        if (studioRefreshTimer) clearInterval(studioRefreshTimer);
        if (studioServeTimer) clearInterval(studioServeTimer);
        studioUnsubscribe?.();
        await studioRepair;
        await studioRefresh;
        await studioStarting;
        await studioPendingCleanup?.();
        studioPendingCleanup = undefined;
        await studioRuntime?.close();
        if (studioStartupInterrupted) throw new Error("Studio startup was interrupted; inspect the existing SDK workspace checkpoint before retrying.");
      }],
      ["terminal-following", () => deps.terminalService?.stop()],
      ["rex-status", () => deps.rexStatusRelay?.stop()],
      ["windows-control", () => closeWindowsControl?.()],
      ["timers", async () => {
        tailnetWatch?.stop();
        deps.resumeMetadataRefresher?.stop();
        if (retentionTimer) clearInterval(retentionTimer);
        if (stuckSweepTimer) stuckSweepTimer.stop();
        pollIntervals?.stop();
        await heartbeat?.stop();
      }],
      ["runtime-probes", () => stopRuntimeProbes()],
      ["proof-source-watch", () => deps.proofSourceWatch?.close()],
      ["health-diagnosis", () => deps.healthDiagnosis?.stop()],
      ["saved-settings-health", () => deps.savedSettingsHealth?.stopPolling()],
      ["watchdog", () => deps.watchdogScheduler?.stop()],
      ["seat-reaper", async () => { deps.seatReaper?.stop(); await deps.seatReaper?.drain(); }],
      ["terminal-reachability", () => deps.terminalReachability?.stop()],
      // The connector's lists already with the account get a short grace, bounded by what's left of this budget.
      ["network-connector", (phase) => Promise.all([deps.networkConnector?.stop({ budgetMs: phase.remainingMs() }), deps.fleetInventory?.stop()])],
      // The machine side of a link to its home (rig host dial-home): its dial loop and live channel end with the daemon.
      ["home-dialer", () => deps.homeDialer?.stop()],
      ["stream-intake", () => deps.streamIntakeCoordinator?.stop()],
      ["draft-delivery", () => deps.sessionTransport?.guardedDelivery?.stop()],
      ["seat-activity", () => deps.seatActivityService?.stop()],
      ["seat-structural-activity", () => deps.seatStructuralActivityService?.stop()],
      ["seat-identity", () => deps.seatIdentityReconciler?.stop()],
      ["periodic-snapshot", () => deps.periodicSnapshotScheduler?.stop()],
      ["gateway", () => deps.gatewaySubsystem?.stop()],
      ["wake-ladder", () => wakeLadderScheduler?.stop()],
      ["event-loop-monitor", () => eventLoopMonitor.stop()],
      ["host-cpu-sampler", () => deps.hostResources?.stop()],
      // Before the connections close: an open queue wait (rig queue wait, a read's waitSeconds) holds its request for up to
      // 50 s, so it answers now with what's there, and its caller gets an answer rather than a cut connection.
      ["queue-waits", () => answerOpenQueueWaits()],
      // HTTP and WebSocket together: an upgraded socket (an open terminal) holds the HTTP server's close until it ends.
      ["connections", () => Promise.all([...servers.map((srv) => closeHttpServer(srv)), closeWebSocketConnections()])],
      // Before tmux control closes: each terminal's pipe stops, including one still opening or still detaching.
      ["terminal-sessions", () => closeTerminalSessions()],
      // After the last request: the tmux control client ends and its session goes with it.
      ["tmux-control", () => deps.tmuxAdapter.closeControlClient()],
      // Then the server OpenRig started, which `tmux -D` keeps up while the daemon runs: it ends if no session is left.
      // Its request is bounded by what's left of this budget, so a server that doesn't answer can't hold the steps after.
      ["tmux-server", (phase) => deps.tmuxAdapter.endEmptyStartedServer({ budgetMs: phase.remainingMs() })],
      ["recorder", async () => {
        deps.requestPhaseObserver?.close();
        if (await drainSlowOpRecorderOnShutdown(deps.slowOpRecorder) !== 0) {
          throw new Error("slow-operation recorder drain incomplete; records may be lost");
        }
      }],
      // #3895: after the services that write; the connection checkpoints for itself again from here.
      ["sqlite-checkpointer", () => walCheckpointer?.stop()],
    ],
    // A service failure, open connection, or lost recorder drain is never clean.
    markClean: () => deps.daemonLifecycleStore.recordStop(deps.daemonBootEpoch, new Date().toISOString()),
  });
  // Repeated signals join the first shutdown instead of bypassing its evidence.
  disarmStartupSignals();
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  if (process.platform === "win32") closeWindowsControl = await startWindowsDaemonControl(OPENRIG_HOME, requestId => shutdown("Windows control", requestId));
  lifecycleReady = true;
  if (process.platform === "win32") {
    windowsControlPublished = true;
    if (monitorsStarted) wakeRecovery.start();
  }

  // Backward-compatible single-server return (callers that just need a
  // handle reference; multi-bind shutdown is wired via signal handlers).
  return servers[0]!;
}

// Only start the server when this file is executed directly (not imported).
// Node resolves junctions before loading ESM; argv retains the launch spelling.
const isDirectRun = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return process.platform === "win32"
      ? fs.realpathSync.native(fileURLToPath(import.meta.url)) === fs.realpathSync.native(entry)
      : import.meta.url === pathToFileURL(entry).href;
  } catch { return false; }
})();

// The entry takes no arguments: a help or version request is answered before the daemon starts or its database opens;
// any other argument gets a warning that it was ignored, and the daemon starts as it would without it.
const entryAnswer = isDirectRun ? daemonEntryArguments(process.argv.slice(2)) : null;

if (entryAnswer?.exit) {
  process.stdout.write(entryAnswer.stdout);
  process.exitCode = 0;
} else if (isDirectRun) {
  if (entryAnswer) process.stderr.write(entryAnswer.stderr);
  // Before anything spawns: the tmux server this daemon starts passes its
  // environment to every seat, so drop the launching session's identity.
  const removed = removeParentSessionEnv(process.env);
  recordLaunchingSessionEnv(removed);
  if (removed.length) console.log(`[openrig] Seats will not inherit the launching session's ${removed.join(", ")}.`);
  startServer(undefined, { asEntry: true });
}
