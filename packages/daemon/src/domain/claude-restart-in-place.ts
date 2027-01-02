import { AppliedLaunchObservationStore } from "./applied-launch-observation-store.js";
import type { AppliedClaudeDeniedMcpServers } from "./claude-denied-mcp-servers.js";
import { claudeDenyInsteadOfPromptingStatus } from "./claude-permission-rules.js";
import { getSelfHostId } from "./hosts/fanout-contract.js";
import type { StatusLineDecision } from "./types.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import { shellQuote, shellWord } from "../adapters/shell-quote.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import type { EventBus } from "./event-bus.js";
import { claudeResumeRotation, type ClaudeLaunchFenceSnapshot, type SessionRegistry } from "./session-registry.js";
import type { HarnessLaunchResult, NodeBinding } from "./runtime-adapter.js";
import type { PersistedEvent, RigEvent } from "./types.js";
import {
  claudeCommandSessionToken, commandNamesClaude, listNativeProcesses, observeClaudeResumeLaunch, processArgv, verifyClaudePaneProcess, verifyPaneEmptyShell,
  type ClaudeLaunchedProcess, type NativeProcessLister, type NativeProcessRow,
} from "./native-process-lineage.js";
import { readNativeExecutablePaths } from "./native-process-executable.js";
import { isShellForeground } from "./shell-classifier.js";
import { waitPaneDead, type PaneCutoverTiming } from "./pane-cutover.js";
import { pinTerminal, signalChecked, type TerminalPin } from "./runtime-exit.js";
import type { PaneTerminal, TmuxAdapter } from "../adapters/tmux.js";
import { rebindAndVerifyPaneIdentity } from "./seat-attention-reconciler.js";
import { captureClaudeContinuation, continuationModelNote, resolveContinuationModel, withContinuationModel, withoutSideloadedOptions, type ClaudeContinuationLaunch,
  type ContinuationModelSource } from "./claude-continuation-launch.js";
import { CLAUDE_PLUGIN_DIRS_ENV, claudeSideloadEnabled } from "./claude-core-plugin-env.js";
import { claudeConversationNeverSaved } from "./native-session-history.js";
import { readClaudeSeatTokenRef } from "./claude-seat-token.js";
import { claudeVersion } from "./hook-bridge.js";
import { readNativeProcessLaunch } from "./native-process-arguments.js";
import { isCustomLauncherScript, isVersionFile, launcherTarget, resolveClaudeLauncher, samePath, versionOfRunningFile, type ClaudeLaunchRecord } from "./claude-launch-record.js";
import { composeClaudeRestartArguments, isHookBridgeHook, type OwnedSettingOutcome, type OwnedSettingSelection } from "./claude-restart-compose.js";
import { claudeMcpConfiguration, claudeRoleMcpLaunchError, legacyClaudeMcpOptOutWarning, reconcileClaudeRoleMcp, type RoleMcpLaunch } from "./role-mcp.js";
import { claudeMcpLaunchEnv } from "./claude-mcp.js";
import {
  defaultInPlaceRestartIo, descendants, executableBase, isStagedLaunchScript, latestRestartStartedSeq, type LastRestart, observeAfterStop, RESTART_FINISHED, RESTART_STARTED, restartHistory, whileRestartInFlight,
  type InPlaceRestartTmux, type ProcessFacts,
} from "./seat-restart-in-place.js";
import { launchedRigRecord } from "./seat-rig-cli.js";
import { readProcessTableCensusNow } from "./process-table.js";

/**
 * #3766 — restart ONE Claude Code seat in place (revision 3 on the issue): stop Claude in the seat's own pane and start it
 * again on the same conversation, with the launch choices it runs with now. Only OpenRig's own settings entries change to
 * what OpenRig selects now (claude-restart-compose.ts), a running launch with no --model carries the seat's saved model
 * (resolveContinuationModel), and the executable is the one the seat's installation selects.
 * The seat keeps its name, pane, queue rows and occupant: no new session row, no generation change, no handover.
 *
 * A sibling of the Codex restarter (seat-restart-in-place.ts), not a generalisation of it: both use the same pane
 * primitives (pane-cutover.ts) and the same restart journal. The caller (SeatLifecycleService) resolves the seat, applies
 * the shared refusals and holds the seat's lifecycle lease around execute.
 *
 * What it does NOT prove: that Claude saved the conversation before it exited, or that each setting took effect once
 * the replacement started; the result names those as not verified. Process startup alone is not continuity.
 */

/** The Claude launch surface this restart reuses (ClaudeCodeAdapter). */
export interface InPlaceClaudeLauncher {
  restartSelections(nodeId: string, executable: string, opts?: { preview?: boolean }): Promise<OwnedSettingSelection>;
  restartRoleMcp(binding: NodeBinding): RoleMcpLaunch;
  buildRestartCommand(binding: NodeBinding, opts: { resumeToken: string; executable: string; args: readonly string[];
    mcpEnv?: Readonly<Record<string, string>>;
    liveArgs?: readonly string[]; configDir: string | null | undefined; launchShell?: string; appliedDeniedMcpServers?: AppliedClaudeDeniedMcpServers }): Promise<{ ok: true; command: string; core: string; posix: boolean; warnings: string[]; claudeNotesFolder?: string | null; statusLineDecision?: StatusLineDecision | null; claudeDenyInsteadOfPrompting?: import("./claude-permission-rules.js").AppliedClaudeDenyInsteadOfPrompting; appliedLaunch?: import("./permission-drift.js").AppliedLaunchObservation } | { ok: false; error: string }>;
  sendRestartCommand(binding: NodeBinding, built: { command: string; posix: boolean }, launch: { resumeToken: string; executable: string }): Promise<HarnessLaunchResult>;
  verifyRestartInPane(binding: NodeBinding, launch: { resumeToken: string; executable: string }): Promise<HarnessLaunchResult>;
}

/** Where the seat's Claude installation's launcher is, and the file it selects now. `retained` only when the launcher
 *  is the one this Claude's launch recorded; one reconstructed afterwards (from the running process's own command line
 *  and PATH) isn't. `customScript`: the launcher selects a script, not Claude itself (a custom wrapper, whose own choice
 *  of Claude is kept). */
export interface ClaudeLauncherEvidence {
  launcher: string | null;
  retained: boolean;
  target: string | null;
  customScript?: boolean;
  detail: string;
}

export interface ClaudeRestartIo {
  readProcess(pid: number): Promise<ProcessFacts | null>;
  /** The running launch's options, mapped by the target's own help, and its config selector. */
  captureLaunch(pid: number, executable: string, sessionName: string): Promise<ClaudeContinuationLaunch>;
  /** The launcher reconstructed from the running process's own command line and PATH, and its current target. */
  resolveLauncher(input: { pid: number; argv: readonly string[]; executablePath: string | null; typed?: string | null;
    lookedUpBy?: "classic" | "managed" }): Promise<ClaudeLauncherEvidence>;
  /** The file a launcher selects now, and whether it is a custom script; null when it isn't an executable file now. */
  launcherTarget(launcher: string): { target: string; customScript: boolean } | null;
  /** `<executable> --version`, bounded, in `env` when given (else the daemon's); null when it can't be read. */
  readVersion(executable: string, env?: Readonly<Record<string, string>>, cwd?: string | null): Promise<string | null>;
  /** A process's environment as the OS reads it (its launch's); null when it can't be read. */
  readEnvironment(pid: number): Promise<Record<string, string> | null>;
  /** A file's change time (ms) and identity, never its contents; null when it can't be read. */
  statFile(path: string): { ctimeMs: number; ino: number; size: number } | null;
  /** The seat's auth reference by name only (a subscription token's label, an API key's), never its value. */
  authReference(nodeId: string): { label: string; kind: "subscription_token" | "api_key"; tokenFile: string } | null;
  /** A running Claude's CLAUDE_CONFIG_DIR (null when unset), or undefined when its environment can't be read. Only that
   *  one value leaves the read. */
  readConfigDir(pid: number): Promise<string | null | undefined>;
}

export interface ClaudeRestartDeps {
  db: BetterSqlite3.Database;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  tmux: InPlaceRestartTmux & Pick<TmuxAdapter, "signalPaneRuntime"> & Partial<Pick<TmuxAdapter, "paneTerminal">>;
  claude: InPlaceClaudeLauncher;
  activity?: { getSeatState(nodeId: string): ArbitratedSeatState | null } | null;
  listProcesses?: NativeProcessLister;
  io?: Partial<ClaudeRestartIo>;
  timing?: Partial<PaneCutoverTiming>;
  now?: () => Date;
  daemonStartedAt?: Date;
  /** The hook bridge, whose in-memory arm for the seat ends when its Claude is about to be stopped (#3766). */
  hookBridge?: { retireArm(nodeId: string): void } | null;
}

export interface ClaudeRestartTarget {
  seat: { rigId: string; rigName: string; logicalId: string; nodeId: string };
  sessionId: string;
  sessionName: string;
  /** The seat's saved choices for its next ordinary launch: shown beside the running ones. Only the saved model is
   *  applied here, and only when the running launch has no --model. A restart reads them under the seat's lifecycle
   *  lease, which setModel waits for, so the saved model can't change before the restart's command is sent. */
  saved: { model: string | null; effort: string | null; posture: string | null };
  /** Unread saved choices are reported, without changing the restart's arguments or comparison. */
  couldNotSee?: string[];
  binding: NodeBinding;
}

export type ClaudeRestartRefusalCode =
  | "pane_unverified" | "pane_shape_unknown" | "resume_binding_unverified" | "launch_unreadable"
  | "restart_in_progress" | "relaunch_unavailable" | "tmux_probe_failed" | "plan_required" | "plan_changed"
  /** #3766 fleet: the run's check under the lease refused (the pane not idle, or the run cancelled); nothing was stopped. */
  | "not_idle"
  /** Claude never saved the conversation the seat's id names (it never took a prompt); nothing was stopped. */
  | "conversation_not_saved";

/** #3766 fleet: the run's check under the seat's lifecycle lease: with --wait-for-idle, one pane-only readiness observation;
 *  every run also checks there for a cancel it accepted. */
export interface FleetIdleCheck { idle: boolean; state: string; detail: string }

export interface ClaudeRestartRefusal { ok: false; code: ClaudeRestartRefusalCode; message: string; guidance?: string; detail?: unknown; plan?: ClaudeRestartReport }

export type ClaudeRestartOutcome = "nothing_to_change" | "restarted" | "not_started" | "incomplete" | "native_unknown";

type PaneShape = "shell_backed" | "direct_native";

export interface ClaudeRestartReport {
  ok: true;
  runtime: "claude-code";
  planOnly: boolean;
  outcome?: ClaudeRestartOutcome;
  message: string;
  /** What --keep-conversation passes back to restart this plan: the selected process, pane, conversation, launcher target
   *  and retained launch choices. Activity, children and other telemetry aren't in it. */
  fingerprint: string;
  seat: ClaudeRestartTarget["seat"];
  sessionName: string;
  pane: string;
  paneShape: PaneShape;
  conversation: { requested: string; proof: "argv" | "rotation"; detail: string;
    /** After a restart: the conversation the replacement is on, and how that was established. */
    observed?: string | null; rotation?: { from: string; to: string; proof: "process_bound" } | null };
  process: { pid: number; startedAt: string | null; executable: string | null };
  launcher: ClaudeLauncherEvidence;
  /** Running-before, target and observed-after, kept apart: a target's version is never reported as a running one. */
  versions: {
    runningBefore: { value: string | null; detail: string };
    target: { executable: string | null; value: string | null; detail: string };
    observedAfter?: { executable: string | null; sameAsTarget: boolean | null; value: string | null; detail: string };
  };
  launch: {
    cwd: string; configDir: { value: string | null; detail: string };
    auth: { reference: string | null; kind: string | null; detail: string };
    /** The model the restart sends (null: no --model), which evidence decided it, and that in words. */
    model: string | null; modelSource: ContinuationModelSource; modelNote: string;
    effort: string | null; permissionMode: string | null;
    /** The option names the restart sends, in order (values aren't shown: settings can hold secrets). */
    options: string[];
    /** Running options the restart can't carry, by name. */
    notCarried: string[];
    wrapper: string[] | null;
  };
  settings: OwnedSettingOutcome[];
  /** Saved choices that differ from the running ones: shown, not applied. */
  savedNotApplied: string[];
  change: { applies: boolean; reasons: string[]; unknown: string[] };
  activity: { state: "working" | "needs_input" | "idle" | "unknown"; needsInput: number | null; detail: string };
  childProcesses: Array<{ pid: number; name: string }>;
  /** The other Claude seats: not restarted. Whether each shares this seat's config dir and auth reference, or unknown. */
  siblings: ClaudeSiblingReport[];
  oldProcess: { pid: number; startedAt: string | null };
  newProcess?: { pid: number; startedAt: string | null };
  paneHeld?: { option: "remain-on-exit"; value: "on"; previous: string | null; detail: string };
  observedAfterStop?: { pane: "present" | "gone" | "unknown"; process: "running" | "partial" | "exited" | "unknown"; detail: string };
  staleRestart?: { startedAt: string; oldPid: number | null; pane: string | null; detail: string };
  lastRestart?: LastRestart;
  remainingStep?: string;
  recoveryCommand?: string;
  /** How the original Claude was stopped: `forced` when it took KILL (or a process of its chain did). */
  stop?: { path: "graceful" | "forced"; detail: string };
  couldNotSee: string[];
  notVerified: string[];
  warnings: string[];
}

export interface ClaudeSiblingReport {
  logicalId: string;
  sessionName: string | null;
  configDir: "same" | "different" | "unknown";
  auth: "same" | "different" | "none" | "unknown";
  effect: string;
}

/** #3766 fleet: one fleet plan's reads of the other Claude seats, shared by its seats' plans so each sibling is read once
 *  per fleet plan rather than once per planned seat. Its pane's pid by pane id; its Claude's config dir by pid and start. */
export interface ClaudeSiblingReads {
  panePid: Map<string, Promise<number | null>>;
  configDir: Map<string, Promise<string | null | undefined>>;
}

export type ClaudeRestartVerifyResult =
  | {
      ok: true; runtime: "claude-code"; seat: ClaudeRestartTarget["seat"]; message: string;
      cutover: { state: "verified" | "not_in_pane" | "seat_restarted_since" | "unknown"; detail: string };
      conversation: { requested: string; stored: string | null; state: "same" | "rotated_with_proof" | "unproven"; detail: string };
      settings: Array<{ name: string; result: string; live: "emitted" | "not_emitted" | "unknown"; detail: string }>;
      versions: { target: string | null; observedAfter: { executable: string | null; sameAsTarget: boolean | null; value: string | null; detail: string } };
    }
  | { ok: false; code: "no_restart_recorded" | "restart_not_completed" | "restart_superseded"; message: string };

/** #3766: the step when the seat's state wasn't observed: a Claude (the original or its replacement) may still run, so no
 *  resume is offered. */
const UNOBSERVED_STEP = (session: string) => `Check the pane (rig capture ${session}) before resuming the conversation: `
  + "a Claude may still be running in the pane, and a resume beside it puts two on the conversation. Nothing was retried.";

/** #3766: the step a stop without a published replacement adds; the seat's launch fence stays pending meanwhile. */
const FENCE_PENDING_STEP = "Until OpenRig next launches Claude in this seat, its hook bridge and identity recorder stay fenced: "
  + "the session identity of whatever Claude runs in the pane isn't recorded, sends to the seat are typed, and each hook-bridge request from that Claude costs the daemon a "
  + "process-table read. Relaunching the seat through OpenRig lifts it.";
const NOT_VERIFIED = [
  "Whether Claude saved the conversation before it exited (TERM, then KILL after the timeout).",
  "Whether each setting took effect in the replacement: its arguments are checked, not its behaviour.",
];

interface Observed {
  report: ClaudeRestartReport;
  top: NativeProcessRow;
  /** Any Claude under the verified one (a launcher shim's child), the verified Claude, then each Claude launcher above
   *  it, up to `top`. */
  chain: NativeProcessRow[];
  panePid: number;
  /** The folder the relaunch is built for: Claude's own (classic), or the seat's recorded folder, as recorded, when it is
   *  Claude's (a managed launch takes only the recorded folder). */
  relaunchCwd: string;
  relaunchArgs: string[];
  /** The running Claude's own arguments, as captured: the settings files they name stay while it may still run. */
  liveArgs: readonly string[];
  /** `launch.claude_sideload`, as this restart read it once: off, the relaunch gets no CLAUDE_CODE_PLUGIN_DIRS from the
   *  pane's shell or its session (#3245). */
  sideload: boolean;
  mcpEnv: Readonly<Record<string, string>>;
  configDir: string | null | undefined;
  executable: string;
  priorRemainOnExit: string | null;
  /** The pane's terminal (its tmux session and server) as the plan read it: every signal of the stop is held to it. Null
   *  when it couldn't be read; undefined when the adapter can't read one. */
  terminal: PaneTerminal | null | undefined;
  launchShell?: string;
  /** What the relaunch's own launch record will say (#3766): the launcher, the file it selects and that file's version,
   *  with the file's identity when the version was read, so a file replaced before the launch isn't credited with it. */
  launchRecord: { launcher: string | null; launcherHow: string; launcherReconstructed: boolean; executable: string; version: string | null;
    stamp: { ctimeMs: number; ino: number; size: number } | null; customScript: boolean };
}

/** `fence`: what the seat's launch fence replaced when this restart entered it (#3766); absent until then. */
interface Progress { stage: string; paneHeld: ClaudeRestartReport["paneHeld"]; fence?: ClaudeLaunchFenceSnapshot | null }

export class ClaudeInPlaceRestart {
  private readonly io: ClaudeRestartIo;
  private readonly timing: PaneCutoverTiming;
  private readonly listProcesses: NativeProcessLister;
  /** A fixture's own lister, when given: the exited proof takes it; otherwise it reads its strict census. */
  private readonly injectedListProcesses?: NativeProcessLister;
  private readonly now: () => Date;
  private readonly daemonStartedAt: Date;

  constructor(private readonly deps: ClaudeRestartDeps) {
    this.io = { ...defaultClaudeRestartIo(deps.db), ...deps.io };
    this.timing = {
      pollMs: deps.timing?.pollMs ?? 100,
      timeoutMs: deps.timing?.timeoutMs ?? 5_000,
      sleep: deps.timing?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    };
    this.listProcesses = deps.listProcesses ?? listNativeProcesses;
    this.injectedListProcesses = deps.listProcesses;
    this.now = deps.now ?? (() => new Date());
    this.daemonStartedAt = deps.daemonStartedAt ?? new Date(Date.now() - process.uptime() * 1000);
  }

  /** The newest started-event seq for a node; a request records it before waiting for the lifecycle lease. */
  latestStartedSeq(nodeId: string): number {
    return latestRestartStartedSeq(this.deps.db, nodeId);
  }

  /** Every check, read-only: the plan a restart would start from, or the refusal it would give. Not a reservation. */
  async plan(target: ClaudeRestartTarget, opts: { siblingReads?: ClaudeSiblingReads } = {}): Promise<ClaudeRestartReport | ClaudeRestartRefusal> {
    const observed = await this.observe(target, null, opts.siblingReads);
    if ("code" in observed) return observed;
    const { report } = observed;
    return { ...report, message: report.change.applies
      ? "Preview only: nothing was stopped or restarted."
      : "Preview only: there is nothing to change, so a restart would return without stopping anything (--restart-anyway overrides that)." };
  }

  /** Under the caller's lifecycle lease: re-observe, compare with the plan the CLI showed, then restart once. */
  async execute(target: ClaudeRestartTarget, input: { reason: string; operator: string | null; seenStartedSeq: number;
    fingerprint: string | null; restartAnyway: boolean;
    /** #3766 fleet: the run this restart is part of, recorded on its events. */
    fleetRun?: string;
    /** #3766 fleet: checked after the plan comparison, before any effect (the run's cancel, and the pane with
     *  --wait-for-idle). A single-seat restart passes none: there, activity is shown for the operator's judgment, not refused. */
    idleCheck?: () => Promise<FleetIdleCheck> }): Promise<ClaudeRestartReport | ClaudeRestartRefusal> {
    const observed = await this.observe(target, input.seenStartedSeq);
    if ("code" in observed) return observed;
    const { report } = observed;
    // Every run starts from a plan the caller has shown: without its fingerprint, this answers with the plan instead.
    if (!input.fingerprint) {
      return { ok: false, code: "plan_required", plan: { ...report, message: "The plan a restart would run." },
        message: "A Claude seat's restart takes the fingerprint of the plan it was shown; nothing was stopped.",
        guidance: "rig seat restart <seat> --keep-conversation --reason <text> shows this plan and passes its fingerprint." };
    }
    if (report.fingerprint !== input.fingerprint) {
      return { ok: false, code: "plan_changed", plan: { ...report, message: "The plan now." },
        message: "The seat changed since its plan was shown (its process, pane, conversation, launcher target or launch choices); nothing was stopped.",
        guidance: "Review the plan now (in plan) and run the restart again if it's still wanted." };
    }
    if (!report.change.applies && !input.restartAnyway) {
      return { ...report, outcome: "nothing_to_change", message: "Nothing to change; the seat was not restarted." };
    }
    if (input.idleCheck) {
      // The pane, not the hook: a draft typed since the turn ended is seen. Text typed after this reading isn't (as with
      // the fingerprint check).
      let check: FleetIdleCheck;
      try { check = await input.idleCheck(); } catch (error) { check = { idle: false, state: "unknown", detail: error instanceof Error ? error.message : String(error) }; }
      if (!check.idle) {
        return { ok: false, code: "not_idle", plan: { ...report, message: "The plan now." }, detail: check,
          message: `The seat's pane read ${check.state}, not idle, under its lease (${check.detail}); nothing was stopped.` };
      }
    }
    const fleet = input.fleetRun ? { fleetRun: input.fleetRun } : {};
    const { sessionName, seat } = target;
    return whileRestartInFlight(seat.nodeId, async () => {
      this.persist({
        type: RESTART_STARTED, runtime: "claude-code", rigId: seat.rigId, nodeId: seat.nodeId, logicalId: seat.logicalId, sessionName,
        pane: report.pane, paneShape: report.paneShape, oldPid: observed.top.pid, oldStartedAt: observed.top.startedAt ?? null,
        conversationId: report.conversation.requested, fingerprint: report.fingerprint, restartAnyway: input.restartAnyway,
        reason: input.reason.trim(), operator: input.operator, ...fleet,
      });
      // From here every exit attempts to record a result, a throw included.
      const progress: Progress = { stage: "stop", paneHeld: undefined };
      let result: ClaudeRestartReport;
      try {
        result = await this.restart(target, observed, progress);
        // Nothing was stopped and the original Claude still runs: its waiters and hooks are admitted as before, and no
        // recovery command is offered (run beside it, it would put a second Claude on the conversation).
        if (result.outcome === "not_started") {
          if (progress.fence !== undefined) this.deps.sessionRegistry.restoreLaunchFence(seat.nodeId, progress.fence);
          const { recoveryCommand: _running, ...rest } = result;
          result = rest;
        }
      } catch (error) {
        // The seat wasn't observed after the error: the original Claude may still run (an error before the stop leaves it
        // running), so no resume is offered beside it.
        result = {
          ...report, outcome: "native_unknown", remainingStep: UNOBSERVED_STEP(target.sessionName),
          ...(progress.paneHeld ? { paneHeld: progress.paneHeld } : {}),
          couldNotSee: [...report.couldNotSee, `what happened after an error during ${progress.stage}: ${error instanceof Error ? error.message : String(error)}`],
          message: `The restart stopped with an error during ${progress.stage}; the seat's state was not observed afterwards. It was not retried.`,
        };
      }
      // A stop with no published replacement leaves the seat's launch fence pending until OpenRig next launches Claude in it.
      if ((result.outcome === "incomplete" || result.outcome === "native_unknown") && progress.fence !== undefined) {
        let fence: ReturnType<SessionRegistry["launchFence"]> = null;
        try { fence = this.deps.sessionRegistry.launchFence(seat.nodeId); } catch { /* unread: no note */ }
        if (fence?.state === "pending") result = { ...result, remainingStep: [result.remainingStep, FENCE_PENDING_STEP].filter(Boolean).join(" ") };
      }
      this.persist({
        type: RESTART_FINISHED, runtime: "claude-code", sessionId: target.sessionId, rigId: seat.rigId, nodeId: seat.nodeId, logicalId: seat.logicalId, sessionName,
        outcome: result.outcome as "restarted" | "not_started" | "incomplete" | "native_unknown",
        newPid: result.newProcess?.pid ?? null, newStartedAt: result.newProcess?.startedAt ?? null,
        conversationId: report.conversation.requested, executable: observed.executable, targetVersion: report.versions.target.value,
        settings: report.settings.map((s) => ({ name: s.name, result: s.result, composed: s.composed })),
        paneHeld: !!result.paneHeld, finishedAt: this.now().toISOString(), ...fleet,
      });
      return result;
    });
  }

  /** The resume to run by hand in the seat's pane. The config directory the running Claude had goes with it, as the
   *  relaunch passes it: a launch can set it for Claude alone, and the pane's shell then doesn't have it. */
  private recoveryCommand(observed: Observed): string {
    const configDir = observed.report.launch.configDir.value;
    return `${configDir ? `env CLAUDE_CONFIG_DIR=${shellQuote(configDir)} ` : ""}${shellQuote(observed.executable)} --resume ${shellQuote(observed.report.conversation.requested)}`;
  }

  private async restart(target: ClaudeRestartTarget, observed: Observed, progress: Progress): Promise<ClaudeRestartReport> {
    const { report, top, panePid } = observed;
    const pane = report.pane;
    const recoveryCommand = this.recoveryCommand(observed);
    const recoveryNote = "The recovery command resumes the conversation by hand; it doesn't carry the seat's launch options, which --plan lists.";
    const launch = { resumeToken: report.conversation.requested, executable: observed.executable };
    // The replacement launches under the seat's current occupant, the one its fence admits. The seat's binding names
    // no generation, and the pane's session environment can name an earlier tenure (an account switch's relaunch starts
    // a new one), whose hooks the bridge refuses as a prior occupant's.
    const generation = this.deps.sessionRegistry.currentOccupantTenure(target.seat.nodeId)?.generationUuid ?? null;
    const binding: NodeBinding = { ...target.binding, ...(generation ? { launchGeneration: generation } : {}), claudeSideload: observed.sideload };

    progress.stage = "build";
    // The relaunch runs in the folder the running Claude runs in (Claude keeps conversations per folder): a managed
    // launch's recorded folder only when it is that folder (checked in observe).
    const built = await this.deps.claude.buildRestartCommand({ ...binding, cwd: observed.relaunchCwd }, { resumeToken: launch.resumeToken, executable: launch.executable,
      args: observed.relaunchArgs, liveArgs: observed.liveArgs, configDir: observed.configDir,
      ...(Object.keys(observed.mcpEnv).length ? { mcpEnv: observed.mcpEnv } : {}), ...(observed.launchShell ? { launchShell: observed.launchShell } : {}),
      // An unknown generation has no record of its own: the newest one is the previous occupant's.
      appliedDeniedMcpServers: this.deps.sessionRegistry.isOccupantGenerationUnknown(target.seat.nodeId) ? undefined
        : new AppliedLaunchObservationStore(this.deps.db).readCurrent(target.seat.nodeId)?.claudeDeniedMcpServers });
    if (!built.ok) {
      return { ...report, outcome: "not_started", message: `Nothing was stopped: the restart command couldn't be built: ${built.error}` };
    }
    report.warnings.push(...built.warnings);
    // The launch about to resume this conversation is recorded once the old Claude is gone and right before the dispatch
    // (the first hook of the replacement may name the conversation Claude continued it as, #1077). It clears the previous
    // launch's process record, so a restart that never stopped Claude must not record it: the running Claude's rotation
    // proof would go with it.
    const recordLaunch = () => this.deps.sessionRegistry.recordResumeLaunch(target.sessionId, launch.resumeToken);

    let launched: HarnessLaunchResult;
    let held: ClaudeRestartReport["paneHeld"];
    // Every signal below is held to the pane's terminal (its tmux session and server) as read now, and to the processes
    // the plan observed, each re-read at its signal.
    const terminal = observed.terminal;
    if (terminal === null) {
      return { ...report, outcome: "not_started", message: "Nothing was stopped: the pane's terminal (its tmux session and server) couldn't be read, so no signal could be held to it." };
    }
    const pin = terminal ? pinTerminal(this.deps.tmux as Pick<TmuxAdapter, "paneTerminal">, terminal) : undefined;
    if (report.paneShape === "shell_backed") {
      progress.stage = "stop";
      this.enterFence(target, progress, generation);
      const stop = await this.stopClaude(observed, pin);
      if (!stop.ok && !stop.signalled) return { ...report, outcome: "not_started", message: `Nothing was stopped: ${stop.failure}.` };
      if (!stop.ok) return this.afterFailedStop(target, report, observed.chain, undefined, recoveryCommand, stop.failure, progress);
      report.stop = { path: stop.path, detail: stop.detail };
      const shell = await this.shellBack(pane, panePid);
      if (shell === "shell_not_back") {
        return { ...report, outcome: "incomplete", recoveryCommand,
          remainingStep: `Check the pane (rig capture ${target.sessionName}); once its shell is back, resume with the recovery command. Nothing was retried. ${recoveryNote}`,
          message: "The original Claude exited (observed), but the pane's shell isn't back in the foreground, so no resume was typed." };
      }
      if (shell === "unknown") {
        return { ...report, outcome: "native_unknown", recoveryCommand, remainingStep: recoveryNote,
          couldNotSee: [...report.couldNotSee, "whether the pane's shell is back in the foreground"],
          message: "The original Claude exited (observed), but the pane could not be observed afterwards; no resume was attempted." };
      }
      progress.stage = "resume";
      recordLaunch();
      launched = await this.deps.claude.sendRestartCommand(binding, built, launch);
    } else {
      // Hold the pane before any signal: without remain-on-exit, Claude exiting would destroy the pane.
      progress.stage = "pane hold";
      const set = await this.deps.tmux.setRemainOnExit(pane, true);
      const readBack = await this.deps.tmux.getPaneLocalOption(pane, "remain-on-exit");
      if (readBack !== "on") {
        const undo = readBack !== observed.priorRemainOnExit ? await this.deps.tmux.restorePaneOption(pane, "remain-on-exit", observed.priorRemainOnExit) : { ok: true as const };
        const why = !set.ok ? set.message : readBack === undefined ? "the setting could not be read back" : `it reads back as ${readBack ?? "unset"}`;
        return { ...report, outcome: "not_started", recoveryCommand,
          ...(undo.ok ? {} : { warnings: [...report.warnings, `remain-on-exit could not be put back to ${observed.priorRemainOnExit ?? "unset"}: ${undo.message}`] }),
          message: `Nothing was stopped: the pane could not be held with remain-on-exit (${why}), so Claude was not signalled and is still running.` };
      }
      held = { option: "remain-on-exit", value: "on", previous: observed.priorRemainOnExit,
        detail: "Left on so the pane survives for recovery; restored only after a verified replacement." };
      progress.paneHeld = held;
      progress.stage = "stop";
      this.enterFence(target, progress, generation);
      const stop = await this.stopClaude(observed, pin);
      if (!stop.ok && !stop.signalled) {
        // Nothing was signalled: the pane isn't held for a recovery that won't be needed.
        const undo = await this.deps.tmux.restorePaneOption(pane, "remain-on-exit", observed.priorRemainOnExit);
        progress.paneHeld = undo.ok ? undefined : held;
        return { ...report, outcome: "not_started", ...(undo.ok ? {} : { paneHeld: held, warnings: [...report.warnings, `remain-on-exit could not be put back to ${observed.priorRemainOnExit ?? "unset"}: ${undo.message}`] }),
          message: `Nothing was stopped: ${stop.failure}.` };
      }
      if (!stop.ok) return this.afterFailedStop(target, report, observed.chain, held, recoveryCommand, stop.failure, progress);
      report.stop = { path: stop.path, detail: stop.detail };
      // The whole chain is gone, the pane's own process with it: held by remain-on-exit, the pane is dead, for the respawn.
      if (!await waitPaneDead(this.deps.tmux, pane, this.timing)) {
        return this.afterFailedStop(target, report, observed.chain, held, recoveryCommand, "the original Claude exited, but the pane didn't read as dead; nothing was respawned", progress);
      }
      progress.stage = "respawn";
      recordLaunch();
      const respawned = await this.deps.tmux.respawnPane(pane, built.command, { cwd: observed.relaunchCwd, groupSeatOf: target.seat.nodeId,
        ...(observed.sideload ? {} : { removeEnv: [CLAUDE_PLUGIN_DIRS_ENV] }) });
      if (!respawned.ok) return this.afterFailedStop(target, report, observed.chain, held, recoveryCommand, `the pane could not be respawned: ${respawned.message}`, progress);
      if (respawned.warnings) report.warnings.push(...respawned.warnings);
      progress.stage = "resume";
      launched = await this.deps.claude.verifyRestartInPane(binding, launch);
    }

    // Only a dispatched replacement owns these arguments; planning and a refused stop keep the prior observation.
    if (generation && (built.appliedLaunch || built.claudeDenyInsteadOfPrompting !== undefined) && (launched.ok || launched.recovery === "attention_required")) {
      const observations = new AppliedLaunchObservationStore(this.deps.db);
      const prior = observations.readCurrent(target.seat.nodeId);
      const applied = built.appliedLaunch ?? (prior?.generationUuid === generation ? prior : {
        runtime: "claude-code", axis: "permission" as const, state: "unknown" as const, value: null,
        reason: "restart_permission_not_observed",
      });
      observations.updateCurrentPermissionObservation(target.seat.nodeId, generation, { ...applied,
        ...(built.claudeDenyInsteadOfPrompting === undefined ? {} : { claudeDenyInsteadOfPrompting: built.claudeDenyInsteadOfPrompting }) });
    }
    if (!launched.ok) {
      if (launched.recovery === "attention_required" && generation && (built.statusLineDecision !== undefined || built.claudeNotesFolder !== undefined)) {
        const observations = new AppliedLaunchObservationStore(this.deps.db);
        observations.updateCurrentClaudeSettings(target.seat.nodeId, generation, {
          statusLineDecision: built.statusLineDecision, claudeNotesFolder: built.claudeNotesFolder,
        });
      }
      const missing = launched.recovery === "retry_fresh";
      // attention_required: the replacement may be running (at a prompt, or still starting), so no resume is offered beside it.
      return {
        ...report, outcome: "incomplete", ...(launched.recovery === "attention_required" ? {} : { recoveryCommand }), ...(held ? { paneHeld: held } : {}),
        remainingStep: missing
          ? `Claude found no saved conversation ${launch.resumeToken} for this seat; no fresh conversation was started. Find where it was saved before resuming. ${recoveryNote}`
          : launched.recovery === "attention_required"
            ? `Resolve what Claude shows in the pane (rig capture ${target.sessionName}); OpenRig answered nothing there. Nothing was retried.`
            : `Check the pane (rig capture ${target.sessionName}); nothing was retried. ${recoveryNote}`,
        message: `The original Claude exited and the resume started in the same pane, but it wasn't proven: ${launched.error}`,
      };
    }
    progress.stage = "identity check";
    // Preparation did not record a launch. Replace only the dispatched launch settings facts.
    if (generation && (built.statusLineDecision !== undefined || built.claudeNotesFolder !== undefined)) {
      const observations = new AppliedLaunchObservationStore(this.deps.db);
      observations.updateCurrentClaudeSettings(target.seat.nodeId, generation, {
        statusLineDecision: built.statusLineDecision, claudeNotesFolder: built.claudeNotesFolder,
      });
    }
    const verified = await this.verifyReplacement(target, report, launched.launchedProcess ?? null, observed.launchRecord);
    if (verified.outcome !== "restarted" || !held) return held ? { ...verified, paneHeld: held } : verified;
    progress.stage = "restoring remain-on-exit";
    const restored = await this.deps.tmux.restorePaneOption(pane, "remain-on-exit", observed.priorRemainOnExit);
    progress.paneHeld = restored.ok ? undefined : held;
    return restored.ok ? verified
      : { ...verified, paneHeld: { ...held, detail: `The replacement is verified, but remain-on-exit could not be restored: ${restored.message}` } };
  }

  /** `--verify`: re-read this restart's evidence without restarting anything or asking for a new model turn. */
  async verify(target: ClaudeRestartTarget, opts: { fleetRun?: string } = {}): Promise<ClaudeRestartVerifyResult> {
    const rows = this.deps.db.prepare("SELECT type, payload FROM events WHERE node_id = ? AND type IN (?, ?) ORDER BY seq DESC LIMIT 1")
      .all(target.seat.nodeId, RESTART_STARTED, RESTART_FINISHED) as Array<{ type: string; payload: string }>;
    const latest = rows[0];
    if (!latest) return { ok: false, code: "no_restart_recorded", message: "This seat has no recorded in-place restart to verify." };
    // #3766 fleet: a run verifies its own restart (a run restarts a seat once), never one that started or finished since.
    if (opts.fleetRun !== undefined && (JSON.parse(latest.payload) as { fleetRun?: string }).fleetRun !== opts.fleetRun) {
      return { ok: false, code: "restart_superseded", message: `Another restart of this seat started or finished after run ${opts.fleetRun}'s, so that restart's live verification isn't available.` };
    }
    if (latest.type === RESTART_STARTED) return { ok: false, code: "restart_not_completed", message: "The latest in-place restart of this seat has not finished." };
    const finished = JSON.parse(latest.payload) as Extract<RigEvent, { type: "seat.restart_in_place_finished"; runtime: "claude-code" }>;
    if (finished.runtime !== "claude-code" || finished.outcome !== "restarted") {
      return { ok: false, code: "restart_not_completed", message: `The latest in-place restart ended ${finished.outcome}; there is nothing to verify.` };
    }
    // A failed or empty process read shows nothing about the replacement: unknown, never "no longer running".
    const rows2 = await Promise.resolve().then(() => this.listProcesses()).catch(() => [] as NativeProcessRow[]);
    const row = rows2.find((candidate) => candidate.pid === finished.newPid && (candidate.startedAt ?? null) === finished.newStartedAt);
    // Running somewhere isn't enough: it must still be the pane's own Claude on the requested conversation (as the
    // Codex verify requires), not, say, a background job after the pane's shell took the foreground back. The process is
    // known by pid and start time, so it's checked as itself, whatever its file is named: in the pane's foreground
    // process group, beneath the pane, naming the conversation.
    const panePid = row && target.binding.tmuxPane ? await this.deps.tmux.getPanePid(target.binding.tmuxPane).catch(() => null) : null;
    const inPane = row && panePid !== null && paneForegroundHolds(rows2, panePid, row, finished.conversationId);
    const cutover = rows2.length === 0
      ? { state: "unknown" as const, detail: "The process table couldn't be read, so whether the restart's replacement still runs in the pane isn't known." }
      : row && panePid === null
      ? { state: "unknown" as const, detail: `Process ${finished.newPid}, the restart's replacement, still runs, but the pane's process couldn't be read, so whether it's the pane's Claude isn't known.` }
      : !row
      ? { state: "seat_restarted_since" as const, detail: "The restart's replacement process is no longer running; what runs in the pane now wasn't started by this restart." }
      : inPane
        ? { state: "verified" as const, detail: `Process ${finished.newPid}, started ${finished.newStartedAt}, the restart's replacement, is still the pane's Claude.` }
        : { state: "not_in_pane" as const, detail: `Process ${finished.newPid}, the restart's replacement, still runs, but it isn't the pane's Claude on the requested conversation now.` };
    const conversation = this.conversationAfter(target, finished.conversationId, finished.newPid !== null && finished.newStartedAt !== null
      ? { pid: finished.newPid, startedAt: finished.newStartedAt } : null);
    const argv = row ? processArgv(row.command) : null;
    const settings = finished.settings.map((setting) => {
      const emitted = argv && setting.composed !== "unknown" ? emittedSetting(argv, setting.name) : null;
      const live: "emitted" | "not_emitted" | "unknown" = emitted === null ? "unknown" : emitted === (setting.composed === "on") ? "emitted" : "not_emitted";
      return { name: setting.name, result: setting.result, live,
        detail: live === "unknown" ? "The replacement's arguments couldn't be compared." : live === "emitted"
          ? "The replacement's arguments carry what the restart composed. Whether Claude acted on it isn't shown here."
          : "The replacement's arguments don't carry what the restart composed." };
    });
    const exe = row ? (row.executablePath ?? (await readNativeExecutablePaths([row.pid]).catch(() => new Map<number, string>())).get(row.pid) ?? null) : null;
    const underRuntime = !!exe && /^(?:node|nodejs|bun)$/.test(nodePath.basename(exe));
    let record: ClaudeLaunchRecord | null = null;
    try { record = this.deps.sessionRegistry.claudeLaunch(target.sessionId); } catch { /* unread */ }
    const ownRecord = record && record.by === "restart_in_place" && record.pid === finished.newPid && record.startedAt === finished.newStartedAt ? record : null;
    return {
      ok: true, runtime: "claude-code", seat: target.seat, cutover, conversation, settings,
      versions: { target: finished.targetVersion, observedAfter: { executable: exe, sameAsTarget: exe && !underRuntime ? samePath(exe, finished.executable) : null,
        value: ownRecord?.version ?? null,
        detail: ownRecord?.version ? `Recorded at the replacement's launch: ${ownRecord.version}, read from the file it was shown to run, unchanged since.`
          : `No version was recorded for the replacement at its launch${ownRecord?.versionNote ? ` (${ownRecord.versionNote})` : ""}; the target's version is a prediction, not its version.` } },
      message: cutover.state === "verified" && conversation.state !== "unproven"
        ? "The restart's replacement still runs in the pane on the requested conversation (or its proven rotation)."
        : "The restart's evidence doesn't hold now; see each part.",
    };
  }

  // -- observation --

  private async observe(target: ClaudeRestartTarget, seenStartedSeq: number | null, siblingReads?: ClaudeSiblingReads): Promise<Observed | ClaudeRestartRefusal> {
    const { binding, sessionName, seat } = target;
    const history = this.restartHistory(seat.nodeId, seenStartedSeq);
    if ("code" in history) return history;

    const pane = binding.tmuxPane;
    let panes: Awaited<ReturnType<InPlaceRestartTmux["listPanes"]>>;
    try { panes = await this.deps.tmux.listPanes(sessionName); } catch (error) {
      return { ok: false, code: "tmux_probe_failed", message: `tmux pane lookup failed: ${(error as Error).message}; nothing was stopped.` };
    }
    if (!pane || panes.length !== 1 || panes[0]?.id !== pane) {
      return { ok: false, code: "pane_unverified", message: `Session "${sessionName}" must have exactly the seat's bound pane ${pane ?? "(none)"}; observed ${panes.map((p) => p.id).join(", ") || "no panes"}. Nothing was stopped.` };
    }

    const row = this.sessionRow(target.sessionId);
    const token = row?.resume_type === "claude_id" ? row.resume_token?.trim() || null : null;
    if (!token) {
      return { ok: false, code: "resume_binding_unverified", message: "The seat's session has no stored Claude conversation id, so there is nothing to resume in place.",
        guidance: "Record the conversation with: rig seat set-resume-token" };
    }
    // A fresh launch records its conversation id before Claude has saved anything under it, and Claude saves a conversation
    // only once it takes a prompt. Resuming one Claude never saved ends the seat ("No conversation found"), so a conversation
    // Claude's own records show was never saved is refused here, before anything is stopped. Records OpenRig can't read, or
    // keeps no projects folder for, proceed as before.
    if (claudeConversationNeverSaved(this.deps.db, target.seat.nodeId, token)) {
      return { ok: false, code: "conversation_not_saved",
        message: `Claude has no saved conversation ${token} for ${target.sessionName}: it never took a prompt, so there is no conversation to keep. Nothing was stopped.`,
        guidance: `Let its first prompt be taken (rig capture ${shellWord(target.sessionName)} shows it), or start it on a blank conversation: rig seat launch ${shellWord(target.sessionName)} --fresh --stop --reason "<why>"` };
    }
    // The process must be on the stored conversation: its argv names it, or names the token a recorded, process-bound
    // rotation started from (#1077).
    const rotation = claudeResumeRotation(row);
    const rows = await this.listProcesses();
    const terminal = this.deps.tmux.paneTerminal ? await this.deps.tmux.paneTerminal(pane) : undefined;
    const panePid = await this.deps.tmux.getPanePid(pane);
    if (!panePid) return { ok: false, code: "pane_unverified", message: "The pane's process could not be read. Nothing was stopped." };
    // The Windows foreground check reads the pane's command too, so the wrapper forwards the adapter's reader.
    const native = await verifyClaudePaneProcess({ target: pane, tmux: { getPanePid: async () => panePid, getPaneCommand: pane => this.deps.tmux.getPaneCommand(pane) }, listProcesses: async () => rows,
      expectedToken: token, rotation });
    if (!native || native.panePid !== panePid) {
      // The agent exited (a crash, its pane back at a prompt): the two-sample idle-shell proof a launch uses, with no child of
      // the shell at all, so a Claude suspended to it (Ctrl+Z) isn't called gone. There's no
      // Claude to restart; the snapshot, the stop and the launch that bring it back on its conversation are named. Same code:
      // readers key on it.
      if (await verifyPaneEmptyShell({ target: pane, tmux: { getPanePid: (p) => this.deps.tmux.getPanePid(p) },
        ...(this.injectedListProcesses ? { listProcesses: this.injectedListProcesses } : {}) }).catch(() => false)) {
        // A snapshot taken now, while the seat is still recorded running, records its current conversation: one taken after the
        // stop records it absent, and an earlier one can hold an older conversation, so no earlier snapshot is named. The shell
        // was seen at one moment, so the check that justifies the stop is named for just before it. The machine these act on is
        // named when this daemon knows its id, so a restart relayed from another machine isn't followed there. A restore keeps a
        // seat's earlier name, so a launched seat can have one the shell would split or run: each name is one shell word.
        const rigName = shellWord(target.seat.rigName), logicalId = shellWord(target.seat.logicalId), seat = shellWord(target.sessionName);
        const selfHost = getSelfHostId();
        return { ok: false, code: "resume_binding_unverified",
          message: `${target.sessionName}'s agent isn't running: its pane holds an idle shell, so there is no Claude process to restart. Nothing was stopped.`,
          guidance: `${selfHost ? `These steps act on the daemon they run on: run them on ${selfHost}, where this seat is. ` : ""}`
            + `To bring it back on its conversation: run rig snapshot ${rigName} now, while this seat is still recorded running, and use the id it prints: `
            + `that snapshot records the seat's current conversation (one taken after the stop records the seat absent, and an earlier one can hold an older conversation). `
            + `Just before the stop, check that rig seat status ${seat} still says its agent exited; if an agent is running there again, don't stop it. `
            + `Then rig seat stop ${seat} --reason "<why>", then rig launch ${rigName} ${logicalId} --snapshot-id <that id> `
            + `(the stop closes the pane; the launch resumes the conversation that snapshot records where the seat's restore policy allows, or says what it would do instead).` };
      }
      return { ok: false, code: "resume_binding_unverified", message: "No single Claude process in the seat's pane could be tied to the stored conversation (its command line couldn't be read as a Claude resume of that conversation: an option OpenRig doesn't recognise, another id, or none, with no recorded rotation covering it). Nothing was stopped." };
    }
    const process = native.process;
    const argv = processArgv(process.command);
    const proof: "argv" | "rotation" = argv.includes(token) ? "argv" : "rotation";

    // Pane shape: Claude is the pane's own process, or runs under its shell (directly or through OpenRig's staged script).
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const chain = [process];
    let top = process;
    while (top.pid !== panePid) {
      const parent = byPid.get(top.ppid);
      if (!parent || !isClaudeLauncher(parent)) break;
      chain.push(parent);
      top = parent;
    }
    const root = byPid.get(panePid);
    const between = byPid.get(top.ppid);
    const viaLaunchScript = !!between && between.ppid === panePid && isStagedLaunchScript(between);
    // A launcher shim can spawn Claude rather than exec it: a Claude-named process below the verified one runs the same
    // conversation too, so the stop waits for it as well.
    const below = descendants(rows, process.pid, chain).filter(runsClaude);
    let paneShape: PaneShape;
    if (top.pid === panePid) paneShape = "direct_native";
    else if (root && (top.ppid === panePid || viaLaunchScript) && isShellForeground(executableBase(root))) paneShape = "shell_backed";
    else return { ok: false, code: "pane_shape_unknown", message: "The pane is neither a shell running Claude (directly or through OpenRig's own launch script) nor Claude itself; nothing was stopped.",
      detail: { panePid, processChain: chain.map((r) => ({ pid: r.pid, ppid: r.ppid, name: r.executableName ?? null })) } };

    // The running launch: its options and config selector, and the installation's launcher and target now.
    const couldNotSee: string[] = [...target.couldNotSee ?? []];
    const warnings: string[] = [];
    const executablePath = process.executablePath ?? (await readNativeExecutablePaths([process.pid]).catch(() => new Map<number, string>())).get(process.pid) ?? null;
    // The installation's launcher: the one this Claude's launch recorded, when the record is this process's; otherwise it
    // is reconstructed from the process's own command line and PATH, and the plan says so.
    let recorded: ClaudeLaunchRecord | null = null;
    try { recorded = this.deps.sessionRegistry.claudeLaunch(target.sessionId); } catch { /* unread: reconstructed */ }
    if (recorded && (recorded.pid !== process.pid || recorded.startedAt !== process.startedAt)) recorded = null;
    // #4488: with no record of this very launch (a move's successor, or a launch from before records), the seat's own
    // most recent recorded start path comes next, before any reconstruction: it is how the seat was started, a wrapper or a
    // shim the pane's shell found included. Its version belongs to another process, so it isn't the running version.
    let seatRecord: ClaudeLaunchRecord | null = null;
    if (!recorded) { try { seatRecord = this.deps.sessionRegistry.latestClaudeLaunch(target.seat.nodeId); } catch { /* unread: reconstructed */ } }
    const startPath = recorded ?? (seatRecord?.launcher && !isVersionFile(seatRecord.launcher) ? seatRecord : null);
    // A record that names only a version-specific file has no launcher to keep (a backstop: every writer now records no
    // launcher when only the running file is named).
    const fromRecord = startPath?.launcher && !isVersionFile(startPath.launcher) ? this.recordedLauncher(startPath) : null;
    // The seat's earlier record counts only while its launcher still resolves: one since removed isn't how this process
    // started, so reconstruction stands, as before records. This process's own record keeps its refusal.
    const launcher = fromRecord && (fromRecord.target || recorded) ? fromRecord
      // With no record of this launch, it found `claude` on a PATH: a classic launch typed it into its shell, and a managed
      // one looked it up on the PATH it gave Claude. That lookup, on the running Claude's own PATH, comes first. A record
      // that names no launcher (a kept pane's relaunch of its file looked nothing up) stays unknown: it isn't looked up.
      : await this.io.resolveLauncher({ pid: process.pid, argv, executablePath, typed: recorded ? null : "claude",
        lookedUpBy: binding.permissionMode === undefined ? "classic" : "managed" });
    if (!launcher.target) {
      return { ok: false, code: "launch_unreadable", message: `The executable to relaunch couldn't be established (${launcher.detail}). Nothing was stopped.`,
        guidance: "Nothing substitutes a fresh start or today's ordinary launch for an unreadable running one." };
    }
    const running = await this.io.captureLaunch(process.pid, launcher.target, sessionName);
    if (!running.args) {
      return { ok: false, code: "launch_unreadable",
        detail: { warnings: running.warnings.map((w) => w.replace(/; using the seat's ordinary (?:launch settings|arguments)\./, "; this restart refuses rather than use the seat's ordinary launch.")) },
        message: "The running Claude's launch couldn't be read or mapped, so it can't be kept: nothing replaces it with today's ordinary launch. Nothing was stopped.",
        guidance: "Its exact arguments are read from the OS (Linux /proc; macOS its launch record) and mapped with the target Claude's --help." };
    }
    // #3245: with launch.claude_sideload off the relaunch leaves off what a fresh launch would, and its pane doesn't get
    // CLAUDE_CODE_PLUGIN_DIRS from the session's environment, where a launch with the setting on may have left it.
    const sideload = claudeSideloadEnabled();
    const kept = { ...running, args: running.args };
    const captured = sideload ? kept : withoutSideloadedOptions(kept);
    warnings.push(...captured.warnings);
    // The folder the running Claude runs in: the relaunch runs there too (Claude keeps conversations per folder).
    const facts = await this.io.readProcess(process.pid);
    const cwd = facts?.cwd ?? null;
    if (!cwd) return { ok: false, code: "launch_unreadable", message: "The working directory the running Claude runs in couldn't be read. Nothing was stopped." };
    // A classic relaunch is typed into the pane's shell and starts in the shell's folder; a managed one changes to the
    // folder it's given. A shell elsewhere would resume the conversation in another folder.
    if (paneShape === "shell_backed" && binding.permissionMode === undefined) {
      const shellCwd = (await this.io.readProcess(panePid))?.cwd ?? null;
      if (!shellCwd) return { ok: false, code: "launch_unreadable", message: "The pane shell's working directory, where the relaunch would start, couldn't be read. Nothing was stopped." };
      if (!samePath(shellCwd, cwd)) {
        return { ok: false, code: "relaunch_unavailable", detail: { claudeCwd: cwd, shellCwd },
          message: `Claude runs in ${cwd}, but the pane's shell is in ${shellCwd}, where a typed relaunch would start and look for the conversation. Nothing was stopped.`,
          guidance: "Return the pane's shell to Claude's folder (or relaunch the seat from its plan) before restarting in place." };
      }
    }
    // A managed launch changes to the seat's recorded folder, and takes only that one, as recorded: the OS reports a
    // resolved path (/private/tmp for /tmp, a symlink's target), which the managed launch would refuse. The same folder
    // reached another way keeps the recorded spelling; a different folder is refused here, before any effect.
    let relaunchCwd = cwd;
    if (binding.permissionMode !== undefined) {
      const seatCwd = binding.cwd ?? null;
      if (!seatCwd || !samePath(seatCwd, cwd)) {
        return { ok: false, code: "relaunch_unavailable", detail: { claudeCwd: cwd, seatCwd },
          message: `Claude runs in ${cwd}, but the seat's managed launch starts in its recorded folder ${seatCwd ?? "(none recorded)"}, where it would look for the conversation. Nothing was stopped.`,
          guidance: "Relaunch the seat from its plan, or record Claude's folder as the seat's, before restarting in place." };
      }
      relaunchCwd = seatCwd;
    }

    const selection = await this.deps.claude.restartSelections(seat.nodeId, launcher.target, { preview: seenStartedSeq === null });
    const settled = composeClaudeRestartArguments(captured.args, selection, { session: sessionName });
    // The one continuation model rule: the running --model is kept; with none, the seat's saved model is carried, so a
    // shared default can't choose instead; with neither, Claude's own resume choice applies. Carrying the saved model
    // isn't a change reason on its own: it never makes a restart that had nothing else to change.
    const modelChoice = resolveContinuationModel({ captured: settled.args, saved: target.saved.model });
    const composed = { ...settled, args: withContinuationModel(settled.args, modelChoice) };
    const roleMcp = this.deps.claude.restartRoleMcp(binding);
    const mcpError = !binding.claudeMcp && claudeRoleMcpLaunchError(roleMcp.args);
    if (mcpError) return { ok: false, code: "relaunch_unavailable", message: `${mcpError} Nothing was stopped.` };
    warnings.push(...roleMcp.warnings);
    const legacyMcpWarning = legacyClaudeMcpOptOutWarning(captured.args, binding.claudeMcp, captured.openrigMcpOptOut);
    if (legacyMcpWarning) warnings.push(legacyMcpWarning);
    const relaunchArgs = reconcileClaudeRoleMcp(composed.args, roleMcp.args, binding.claudeMcp, captured.openrigMcpOptOut);
    const mcpEnv = claudeMcpLaunchEnv(binding.claudeMcp, captured.openrigMcpOptOut);
    // The target file's identity, taken before its version is read: the relaunch's record credits that version only when
    // the file it launches still has it.
    const targetStamp = this.io.statFile(launcher.target);
    // A custom launcher script chooses its Claude itself, possibly by its environment: it's asked in the seat's (the
    // running Claude's, as the OS reads it), and its answer is a prediction of what the relaunch selects.
    const seatEnv = launcher.customScript ? await this.io.readEnvironment(process.pid).catch(() => null) : null;
    const targetVersion = launcher.customScript ? await this.io.readVersion(launcher.target, seatEnv ?? undefined, seatEnv ? cwd : null)
      : await this.io.readVersion(launcher.target);

    let launchShell: string | undefined;
    if (binding.launchWrapper?.length) {
      launchShell = paneShape === "shell_backed" ? executableBase(root!) : ((await this.deps.tmux.getDefaultShell?.()) ?? "");
      if (!launchShell) return { ok: false, code: "relaunch_unavailable", message: "The shell that will run the wrapped relaunch could not be determined. Nothing was stopped." };
    }
    let priorRemainOnExit: string | null = null;
    if (paneShape === "direct_native") {
      const prior = await this.deps.tmux.getPaneLocalOption(pane, "remain-on-exit");
      if (prior === undefined) return { ok: false, code: "tmux_probe_failed", message: "The pane's remain-on-exit setting could not be read, so it could not be put back; nothing was stopped." };
      priorRemainOnExit = prior;
    }

    // Version and settings comparison. The running Claude's version is the one recorded at its launch (a file replaced
    // since would report the new one); the target's is read now. Only both known and equal is "no version change":
    // unknown is never equality, and never an update either. Without the installation's launcher (only the file the
    // running Claude runs could be found), the target is that same file, so an update can't be seen: unknown.
    const runningBefore = recorded?.version ?? null;
    const unknown: string[] = [];
    const reasons: string[] = [];
    const promptChoice = claudeDenyInsteadOfPromptingStatus(this.deps.db, seat.nodeId,
      new AppliedLaunchObservationStore(this.deps.db).readCurrent(seat.nodeId)?.claudeDenyInsteadOfPrompting);
    if (promptChoice?.saved.state === "recorded" && promptChoice.lastLaunch.state === "unknown") {
      unknown.push("the last launch's denyInsteadOfPrompting value (not observed; the saved choice will be recomposed at launch)");
    }
    // A pane shell alias or function was this seat's `claude`: only that shell runs it, and a restart in place relaunches the
    // file instead. Said, never refused (`--restart-anyway` is the person's confirmation).
    const shellOnly = (recorded ?? seatRecord)?.paneShell;
    if (shellOnly === "alias" || shellOnly === "function") {
      unknown.push(`the seat's \`claude\` is a shell ${shellOnly} in its pane, which a restart in place doesn't run; it relaunches ${launcher.target} instead`);
    }
    if (!launcher.launcher) {
      unknown.push(`the installation's launcher (${launcher.detail})`);
    } else if (launcher.customScript && !seatEnv) {
      unknown.push("the Claude the custom launcher script selects in the seat's environment (the running Claude's environment couldn't be read, so the script was asked in the daemon's, which may choose differently)");
    } else if (runningBefore && targetVersion) {
      if (runningBefore !== targetVersion) reasons.push(`Claude ${runningBefore} → ${targetVersion}: the installation's launcher selects another version now`);
    } else {
      unknown.push(!runningBefore
        ? `the running Claude's version (${recorded ? recorded.versionNote ?? "it couldn't be read at its launch" : `no version was recorded at its launch${UNRECORDED_LAUNCHES}`})`
        : "the target's version (it couldn't be read now)");
    }
    for (const setting of composed.settings) {
      if (setting.result === "set" || setting.result === "cleared") reasons.push(`${setting.name}: ${setting.detail}`);
    }
    if (claudeMcpConfiguration(captured.args) !== claudeMcpConfiguration(relaunchArgs)
      || (binding.claudeMcp === "none") !== (captured.openrigMcpOptOut === true)) {
      reasons.push("MCP: the current role servers or OpenRig opt-out differ from the running launch");
    }
    // #3245: with launch.claude_sideload off, what the relaunch leaves off that the running Claude has is a change too.
    if (!sideload) {
      if (captured !== kept) reasons.push(`launch.claude_sideload is off: the relaunch leaves off ${captured.dropped?.filter((flag) => !kept.dropped?.includes(flag)).join(", ")}`);
      const env = await this.io.readEnvironment(process.pid).catch(() => null);
      if (!env) unknown.push(`whether the running Claude has ${CLAUDE_PLUGIN_DIRS_ENV} (its environment couldn't be read), which the relaunch leaves off with launch.claude_sideload off`);
      else if (env[CLAUDE_PLUGIN_DIRS_ENV] !== undefined) reasons.push(`launch.claude_sideload is off: the relaunch leaves off the running Claude's ${CLAUDE_PLUGIN_DIRS_ENV}`);
    }
    const applies = reasons.length > 0 || unknown.length > 0;

    const options = relaunchArgs.filter((arg) => arg.startsWith("-")).map((arg) => arg.split("=", 1)[0]!);
    const valueOf = (flag: string) => {
      const at = composed.args.lastIndexOf(flag);
      const inline = [...composed.args].reverse().find((arg) => arg.startsWith(`${flag}=`));
      return inline?.slice(flag.length + 1) ?? (at >= 0 ? composed.args[at + 1] ?? null : null);
    };
    const runningEffort = valueOf("--effort");
    const bypass = composed.args.includes("--dangerously-skip-permissions");
    const runningMode = bypass ? "bypassPermissions (--dangerously-skip-permissions)" : valueOf("--permission-mode");
    // The Claude permission mode each side launches with: no flag is Claude's default.
    const runningModeName = bypass ? "bypassPermissions" : runningMode ?? "default";
    const modelNote = continuationModelNote(modelChoice);
    const savedNotApplied = [
      // A read-only plan does not stage settings or predict native true precedence; name the explicit apply path.
      ...(promptChoice ? [`Saved denyInsteadOfPrompting: ${promptChoice.saved.state === "recorded" ? promptChoice.saved.value : promptChoice.saved.state === "none" ? "inherit" : "unavailable (launch uses inherit with a warning)"}; last launch: ${promptChoice.lastLaunch.state === "sent" ? promptChoice.lastLaunch.value : promptChoice.lastLaunch.state}. This saved choice alone is not a compared change reason. To recompose it now: rig seat restart <seat> --keep-conversation --restart-anyway --reason "<why>". A true in user, managed or authored --settings still wins.`] : []),
      // Only a saved model the running --model is kept over isn't applied; one carried because the launch had none is.
      ...(modelChoice.source === "captured" && modelChoice.saved && modelChoice.saved !== modelChoice.running ? [modelNote] : []),
      ...(target.saved.effort && target.saved.effort !== runningEffort ? [`The saved effort ${target.saved.effort} isn't applied; the running ${runningEffort ?? "(no --effort flag)"} is kept.`] : []),
      ...(target.saved.posture && target.saved.posture !== runningModeName
        ? [`The saved permission selection (${target.saved.posture}) isn't applied; restart uses the launch-time arguments: permission flags apply again; with none, Claude's own resume decides the mode. The saved mode applies on the next managed launch, including a restore that resumes this conversation. A fresh launch starts a new conversation; preview it without changes: rig seat launch <seat> --fresh --plan.`] : []),
    ];
    const auth = this.io.authReference(seat.nodeId);
    const configDir = captured.configDir ?? null;
    const fingerprint = digest({
      pid: process.pid, startedAt: process.startedAt ?? null, pane, paneShape, conversation: token,
      launcher: launcher.launcher, target: launcher.target, targetStamp, args: relaunchArgs, mcpEnv,
      configDir, cwd, wrapper: binding.launchWrapper ?? null, settings: composed.settings.map((s) => [s.name, s.result, s.composed]),
      promptChoice: promptChoice?.saved ?? null,
      // What the run applies besides the arguments: the seat's token reference, the permission selection that picks the
      // managed or classic launch, and the shell a wrapped relaunch runs in.
      auth: auth ? [auth.label, auth.kind, auth.tokenFile] : null, permission: [binding.permissionMode ?? null, binding.launchPosture ?? null], launchShell: launchShell ?? null,
      // #3245: the setting decides the relaunch's options and environment, whatever its arguments.
      sideload,
    });
    if (!targetVersion) couldNotSee.push(`the target's version (${launcher.target} --version)`);
    if (!executablePath) couldNotSee.push("the running Claude's executable file (the OS didn't name it)");
    if (!targetStamp) couldNotSee.push(`the target file's change time (${launcher.target})`);
    const activity = this.activity(seat.nodeId);
    if (activity.state === "unknown" && activity.needsInput === null) couldNotSee.push("the seat's activity (no evidence)");
    const siblings = await this.siblings(seat.nodeId, rows, configDir, auth, siblingReads);

    const report: ClaudeRestartReport = {
      ok: true, runtime: "claude-code", planOnly: seenStartedSeq === null, message: "", fingerprint, seat, sessionName, pane, paneShape,
      conversation: { requested: token, proof,
        detail: proof === "argv" ? "The running Claude's command line names the stored conversation."
          : `The running Claude's command line names ${rotation?.token}, which a recorded, process-bound rotation continued as the stored conversation.` },
      process: { pid: process.pid, startedAt: process.startedAt ?? null, executable: executablePath },
      launcher,
      versions: {
        runningBefore: recorded
          ? { value: recorded.version, detail: recorded.version ? `${recorded.executable ?? "Its file"} --version, read at this Claude's launch.`
            : `It couldn't be established at this Claude's launch (${recorded.versionNote ?? "--version couldn't be read"}); it stays unknown.` }
          : { value: null, detail: `No version was recorded at this Claude's launch${UNRECORDED_LAUNCHES}; --version on a file that may have been replaced since wouldn't recover it.` },
        target: { executable: launcher.target, value: targetVersion, detail: !targetVersion ? "The target's version couldn't be read; it stays unknown."
          : !launcher.customScript ? `${launcher.target} --version, read now.`
          : `${launcher.target} --version, read now in ${seatEnv ? "the seat's environment (the running Claude's)" : "the daemon's environment (the seat's couldn't be read)"}: the custom launcher script's prediction, not a version anything has run.` },
      },
      launch: {
        cwd, configDir: { value: configDir, detail: configDir ? "CLAUDE_CONFIG_DIR, from the running Claude's environment." : "The running Claude has no CLAUDE_CONFIG_DIR; Claude's default applies." },
        auth: auth ? { reference: auth.label, kind: auth.kind, detail: "The seat's current auth reference, by name; its value isn't read. Which reference the running Claude started with isn't recorded; the relaunch applies this one." }
          : { reference: null, kind: null, detail: "The seat has no auth reference of its own; the pane's ordinary credential channel applies." },
        model: modelChoice.model, modelSource: modelChoice.source, modelNote,
        effort: runningEffort, permissionMode: runningMode, options, notCarried: captured.dropped ?? [],
        wrapper: binding.launchWrapper?.length ? [...binding.launchWrapper] : null,
      },
      settings: composed.settings,
      savedNotApplied,
      change: { applies, reasons, unknown },
      activity,
      childProcesses: descendants(rows, process.pid, chain).map((r) => ({ pid: r.pid, name: executableBase(r) })),
      siblings,
      oldProcess: { pid: top.pid, startedAt: top.startedAt ?? null },
      ...history,
      couldNotSee,
      notVerified: NOT_VERIFIED,
      warnings,
    };
    return { report, top, chain: [...below, ...chain], panePid, relaunchCwd, relaunchArgs, liveArgs: running.args,
      mcpEnv, configDir: captured.configDir, sideload, executable: launcher.target, priorRemainOnExit, terminal,
      ...(launchShell ? { launchShell } : {}),
      launchRecord: { launcher: launcher.launcher,
        // The seat's start path (this Claude's record, else the seat's latest) keeps its own account of where it came from.
        launcherHow: !launcher.launcher ? `no launcher: ${launcher.detail}` : startPath?.launcher === launcher.launcher ? startPath.launcherHow
          : "reconstructed by the in-place restart from the previous Claude's command line and PATH",
        // A launcher that came from a reconstruction stays one, through every later relaunch's record.
        launcherReconstructed: !!launcher.launcher && (startPath?.launcher === launcher.launcher ? startPath.launcherReconstructed === true : true),
        executable: launcher.target, version: targetVersion, stamp: targetStamp, customScript: launcher.customScript === true } };
  }

  /** A launcher this Claude's launch recorded, and what it selects now: after a native update its symlink names a new
   *  version directory, so the relaunch runs that, not the file the running Claude runs. */
  private recordedLauncher(record: ClaudeLaunchRecord): ClaudeLauncherEvidence {
    const launcher = record.launcher!;
    // Recorded, but reconstructed when it was: carried forward, never retained from a launch that named it.
    const retained = record.launcherReconstructed !== true;
    const how = retained ? record.launcherHow : `${record.launcherHow}; a reconstruction, carried forward`;
    const now = this.io.launcherTarget(launcher);
    if (!now) return { launcher, retained, target: null, detail: `recorded at this Claude's launch (${how}), but ${launcher} isn't an executable file now` };
    return { launcher, retained, target: now.target, customScript: now.customScript,
      detail: `recorded at this Claude's launch (${how}); it selects ${now.target} now${now.customScript ? CUSTOM_SCRIPT_NOTE : ""}` };
  }


  private sessionRow(sessionId: string) {
    return this.deps.db.prepare("SELECT resume_type, resume_token, resume_provenance, resume_rotated_from, resume_rotated_process, resume_launch_process FROM sessions WHERE id = ?")
      .get(sessionId) as { resume_type: string | null; resume_token: string | null; resume_provenance: string | null; resume_rotated_from: string | null;
        resume_rotated_process: string | null; resume_launch_process: string | null } | undefined;
  }

  /** The conversation the replacement is on: the requested one, or a rotation of it that this launch's own process
   *  recorded. An unrelated id, another process's rotation or a stale marker stays unproven. */
  private conversationAfter(target: ClaudeRestartTarget, requested: string, replacement: ClaudeLaunchedProcess | null):
    { requested: string; stored: string | null; state: "same" | "rotated_with_proof" | "unproven"; detail: string } {
    const row = this.sessionRow(target.sessionId);
    const stored = row?.resume_type === "claude_id" ? row.resume_token?.trim() || null : null;
    if (stored === requested) return { requested, stored, state: "same", detail: "The seat's stored conversation is the one the restart resumed." };
    const rotation = claudeResumeRotation(row);
    if (rotation && rotation.token === requested && replacement
      && rotation.process.pid === replacement.pid && rotation.process.startedAt === replacement.startedAt) {
      return { requested, stored, state: "rotated_with_proof", detail: `Claude continued ${requested} as ${stored}, recorded by the replacement's own first hook.` };
    }
    return { requested, stored, state: "unproven",
      detail: stored ? `The stored conversation is ${stored}, and no rotation from ${requested} recorded by the replacement process covers it.` : "The seat has no stored conversation now." };
  }

  private restartHistory(nodeId: string, seenStartedSeq: number | null):
    | Pick<ClaudeRestartReport, "staleRestart" | "lastRestart"> | ClaudeRestartRefusal {
    return restartHistory(this.deps.db, nodeId, seenStartedSeq, this.daemonStartedAt);
  }

  /** #3766, before the old Claude is stopped: the seat's launch fence goes pending for its current occupant and its
   *  bridge arm is cleared (persisted and in memory), so no waiter or hook of the old process can act for the
   *  replacement. Its process is published, and the fence required, when the launch path observes it (verifyReplacement,
   *  under this lease, before any wait that depends on a hook). */
  private enterFence(target: ClaudeRestartTarget, progress: Progress, generation: string | null): void {
    progress.fence = this.deps.sessionRegistry.enterLaunchFence(target.seat.nodeId, generation);
    this.deps.hookBridge?.retireArm(target.seat.nodeId);
  }

  /** #3766, the maintainer's item 5: stop the planned Claude and its chain (a launcher above it, a Claude a shim started
   *  below it), in either pane shape, through checked signals (runtime-exit.ts `signalChecked`). TERM goes to the planned
   *  Claude only while, re-read at the signal, the pane's own process is the one the plan read, every process of the chain
   *  still runs (each by pid and start time) and the pane's terminal is unchanged. Then the whole chain must be gone; a
   *  link still running after the timeout gets KILL, only while it is still that process. */
  private async stopClaude(observed: Observed, pin: TerminalPin | undefined):
    Promise<{ ok: true; path: "graceful" | "forced"; detail: string } | { ok: false; signalled: boolean; failure: string }> {
    const pane = observed.report.pane;
    const claude = observed.chain.find((link) => link.pid === observed.report.process.pid) ?? observed.chain[0]!;
    const same = (row: NativeProcessRow, link: NativeProcessRow) => row.pid === link.pid && (row.startedAt ?? null) === (link.startedAt ?? null) && row.state !== "Z";
    const read = async (): Promise<NativeProcessRow[] | null> => { try { const rows = await this.listProcesses(); return rows.length ? rows : null; } catch { return null; } };
    const running = (rows: NativeProcessRow[]) => observed.chain.filter((link) => rows.some((row) => same(row, link)));
    const started = Date.now();
    const seconds = () => `${((Date.now() - started) / 1000).toFixed(1)} s`;

    const term = await signalChecked(this.deps.tmux, pane, claude.pid, "TERM", pin, async (resolved) => {
      if (resolved !== pane || await this.deps.tmux.getPanePid(resolved) !== observed.panePid) return false;
      const rows = await read();
      return !!rows && running(rows).length === observed.chain.length;
    });
    if (!term.ok && term.why !== "signal_unknown") return { ok: false, signalled: false, failure: term.why === "process"
      ? "the pane's Claude, or the pane's own process, isn't the one the plan observed now (pid and start time, re-read at the signal)"
      : term.message };

    const wait = async (): Promise<NativeProcessRow[] | "gone" | null> => {
      const polls = Math.max(1, Math.ceil(this.timing.timeoutMs / this.timing.pollMs));
      let last: NativeProcessRow[] | null = null;
      for (let i = 0; i <= polls; i++) {
        const rows = await read();
        if (rows) { last = running(rows); if (!last.length) return "gone"; }
        if (i < polls) await this.timing.sleep(this.timing.pollMs);
      }
      return last;
    };
    const window = `${(this.timing.timeoutMs / 1000).toFixed(1)} s`;
    if (!term.ok) {
      // The TERM was attempted after its check held, then failed: it may have reached Claude (or Claude had already
      // exited). Claude gets the same exit window as after a TERM (a wait, never another signal); then the chain is read
      // as for any stop that didn't complete, with the pane still held, and nothing is resumed.
      await wait();
      return { ok: false, signalled: true, failure: term.message };
    }
    const first = await wait();
    if (first === "gone") return { ok: true, path: "graceful", detail: `Claude exited on TERM in ${seconds()}.` };
    if (first === null) return { ok: false, signalled: true, failure: "Claude was sent TERM, but its exit couldn't be checked: the process table couldn't be read" };
    const killed: number[] = [];
    for (const link of first) {
      const kill = await signalChecked(this.deps.tmux, pane, link.pid, "KILL", pin, async () => {
        const rows = await read();
        return !!rows && rows.some((row) => same(row, link));
      });
      if (kill.ok) killed.push(link.pid);
      else if (kill.why === "signal_unknown") {
        // As after a failed TERM: the KILL may have landed, so Claude gets the same window (a wait, no further signal).
        await wait();
        return { ok: false, signalled: true, failure: `Claude didn't exit within ${window} of TERM, and ${kill.message}` };
      }
      else if (kill.why !== "process") return { ok: false, signalled: true, failure: `Claude didn't exit within ${window} of TERM, and KILL wasn't sent to pid ${link.pid}: ${kill.message}` };
    }
    const after = await wait();
    if (after === "gone" && killed.length === 0) {
      // Every survivor exited before its KILL's check: nothing was killed.
      return { ok: true, path: "graceful", detail: `Claude exited by itself just past the ${window} TERM window; no KILL was sent.` };
    }
    if (after === "gone") {
      return { ok: true, path: "forced", detail: `Claude didn't exit within ${window} of TERM; pid ${killed.join(", ")} ${killed.length === 1 ? "was" : "were"} killed.` };
    }
    if (after === null) return { ok: false, signalled: true, failure: `Claude was sent TERM and KILL, but its exit couldn't be checked: the process table couldn't be read` };
    return { ok: false, signalled: true, failure: `pid ${after.map((link) => link.pid).join(", ")} survived TERM and KILL` };
  }

  /** Shell-backed, after the chain is gone: the pane's shell is back in the foreground (a typed resume can go there),
   *  isn't ("shell_not_back"), or couldn't be read. */
  private async shellBack(pane: string, panePid: number): Promise<"stopped" | "shell_not_back" | "unknown"> {
    const polls = Math.max(1, Math.ceil(this.timing.timeoutMs / this.timing.pollMs));
    let last: "stopped" | "shell_not_back" | "unknown" = "unknown";
    for (let i = 0; i <= polls; i++) {
      const rows = await Promise.resolve().then(() => this.listProcesses()).catch(() => [] as NativeProcessRow[]);
      if (rows.length) {
        const command = await this.deps.tmux.getPaneCommand(pane);
        last = command !== null && isShellForeground(command) && rows.some((row) => row.pid === panePid) ? "stopped" : "shell_not_back";
        if (last === "stopped") return last;
      }
      if (i < polls) await this.timing.sleep(this.timing.pollMs);
    }
    return last;
  }

  private async verifyReplacement(target: ClaudeRestartTarget, report: ClaudeRestartReport, pinned: ClaudeLaunchedProcess | null,
    launchRecord: Observed["launchRecord"]): Promise<ClaudeRestartReport> {
    const requested = report.conversation.requested;
    // The replacement's own launch record: the target's version counts as the replacement's only when the file it was
    // started from is the one whose version was read, unchanged since.
    // A custom launcher script's answer is a prediction: the replacement's version is its own file's, read once it's observed.
    let recordedVersion: string | null = null;
    // The rig command the replacement's own PATH leads to (seat-rig-cli.ts): its seat link, or for a managed relaunch the
    // first rig on the PATH it was given. Read once per launched process before its record is written; only those paths
    // are kept from the environment. The environment read is by pid: it counts only while that pid is still the launched
    // process, read again after it by a census begun then (the injected lister, when there is one). A shared read already
    // under way may have listed the processes before a pid was reused.
    type RigRead = { pid: number; startedAt: string; rig: ReturnType<typeof launchedRigRecord> };
    let rigCliRead: RigRead | null = null;
    const listNow = async (): Promise<Array<{ pid: number; startedAt?: string }>> =>
      this.deps.listProcesses ? await this.deps.listProcesses() : (await readProcessTableCensusNow()).rows;
    const readRigCli = async (launched: ClaudeLaunchedProcess): Promise<void> => {
      const known = rigCliRead as RigRead | null;
      if (known && known.pid === launched.pid && known.startedAt === launched.startedAt) return;
      const env = await this.io.readEnvironment(launched.pid).catch(() => null);
      const still = !!env && (await Promise.resolve().then(listNow).catch(() => []))
        .some((row) => row.pid === launched.pid && (row.startedAt ?? null) === (launched.startedAt ?? null));
      rigCliRead = { pid: launched.pid, startedAt: launched.startedAt, rig: still ? launchedRigRecord(env) : null };
    };
    // A write with no rig of its own keeps the rig the session's record already names for this very process (pid and start
    // time): rig doctor's live read adds one to a record that names none, and can land between this restart's writes (while
    // a custom launcher's replacement's version is read), so a later write here doesn't drop it.
    const recordedRig = (launched: ClaudeLaunchedProcess): Pick<ClaudeLaunchRecord, "rigCli" | "rigVia" | "rigPath"> | null => {
      let record: ClaudeLaunchRecord | null;
      try { record = this.deps.sessionRegistry.claudeLaunch(target.sessionId); } catch { record = null; }
      if (!record?.rigCli || record.pid !== launched.pid || record.startedAt !== launched.startedAt) return null;
      return { rigCli: record.rigCli, ...(record.rigVia ? { rigVia: record.rigVia } : {}), ...(record.rigPath ? { rigPath: record.rigPath } : {}) };
    };
    const recordLaunch = (launched: ClaudeLaunchedProcess, versionNote?: string, observedVersion?: string | null) => {
      const now = this.io.statFile(launchRecord.executable);
      const unchanged = !!launchRecord.stamp && !!now && now.ino === launchRecord.stamp.ino && now.size === launchRecord.stamp.size
        && now.ctimeMs === launchRecord.stamp.ctimeMs;
      if (observedVersion === undefined && launchRecord.customScript && !versionNote) {
        versionNote = "the custom launcher script's answer is a prediction, and the replacement's own file wasn't read";
      }
      recordedVersion = observedVersion !== undefined ? observedVersion : unchanged && !versionNote ? launchRecord.version : null;
      const read = rigCliRead as RigRead | null;
      const rig = (read && read.pid === launched.pid && read.startedAt === launched.startedAt ? read.rig : null) ?? recordedRig(launched);
      try {
        this.deps.sessionRegistry.recordClaudeLaunch(target.sessionId, { pid: launched.pid, startedAt: launched.startedAt, launcher: launchRecord.launcher,
          launcherHow: launchRecord.launcherHow, ...(launchRecord.launcherReconstructed ? { launcherReconstructed: true } : {}),
          executable: launchRecord.executable, version: recordedVersion, ...(versionNote ? { versionNote } : {}),
          by: "restart_in_place", recordedAt: this.now().toISOString(), ...(rig ?? {}) });
      } catch { /* unrecorded: a later restart reports this one's version as unknown */ }
    };
    const polls = Math.max(1, Math.ceil(this.timing.timeoutMs / this.timing.pollMs));
    for (let attempt = 0; ; attempt++) {
      const launched = pinned ?? await observeClaudeResumeLaunch({ target: report.pane, tmux: this.deps.tmux, listProcesses: this.listProcesses, token: requested });
      if (launched) this.deps.sessionRegistry.recordResumeLaunchProcess(target.sessionId, requested, launched);
      const row = this.sessionRow(target.sessionId);
      const stored = row?.resume_type === "claude_id" ? row.resume_token?.trim() || null : null;
      const identity = await rebindAndVerifyPaneIdentity({
        db: this.deps.db, sessionRegistry: this.deps.sessionRegistry, tmux: this.deps.tmux, nodeId: target.seat.nodeId,
        sessionName: target.sessionName, runtime: "claude-code", expectedResumeToken: stored ?? requested, requireExactResumeLineage: true,
        resumeRotation: claudeResumeRotation(row), listProcesses: this.listProcesses, explainFailure: attempt >= polls,
      });
      // The pane check proves the pane's Claude on this conversation; the replacement is reported only when that is the
      // process the launch pinned (by pid and start time), never one that took the pane after the pinned one exited.
      const proved = identity.ok ? identity.nativeProcess : undefined;
      const another = !!launched && !!proved && (proved.pid !== launched.pid || (!!proved.startedAt && proved.startedAt !== launched.startedAt));
      // The launch is recorded for the launched process, as before, unless the pane check proved another one.
      if (launched && !another) {
        await readRigCli(launched);
        recordLaunch(launched);
      }
      if (!launched || !identity.ok || another) {
        if (attempt < polls) { await this.timing.sleep(this.timing.pollMs); continue; }
        return { ...report, outcome: "native_unknown",
          couldNotSee: [...report.couldNotSee, `the replacement Claude's identity: ${!identity.ok ? identity.detail : another
            ? `the pane's Claude on this conversation is pid ${proved!.pid}, not the launched pid ${launched!.pid}` : "its process wasn't observed"}`],
          message: "Claude reported a resumed conversation, but the process in the pane could not be proven to be that conversation. Nothing was retried." };
      }
      const conversation = this.conversationAfter(target, requested, launched);
      // The replacement's file is read for the launched process by pid and start time, never by pid alone: a pid reused by
      // another process since (an older Claude, say) isn't the replacement, and then its file and version stay unknown.
      const isLaunched = (r: NativeProcessRow) => r.pid === launched.pid && (r.startedAt ?? null) === (launched.startedAt ?? null);
      const after = (await this.listProcesses()).find(isLaunched);
      let exe = after?.executablePath ?? null;
      if (after && !exe) {
        // The OS's path read is by pid: it counts only while that pid is still the launched process, read again after it.
        const read = (await readNativeExecutablePaths([launched.pid]).catch(() => new Map<number, string>())).get(launched.pid) ?? null;
        exe = read && (await this.listProcesses()).some(isLaunched) ? read : null;
      }
      const unbound = !after;
      const underRuntime = !!exe && /^(?:node|nodejs|bun)$/.test(nodePath.basename(exe));
      const sameAsTarget = exe && !underRuntime && report.versions.target.executable ? samePath(exe, report.versions.target.executable) : null;
      // The OS names another file for the replacement than the target: the target's version isn't its, unless the target
      // is a custom script, whose Claude is meant to be another file.
      if (sameAsTarget === false && !launchRecord.customScript && recordedVersion) {
        recordLaunch(launched, `the OS names ${exe} for the replacement, not the target ${launchRecord.executable}`);
      }
      let observedNote: string | null = null;
      if (launchRecord.customScript) {
        // The Claude the script selected, as the OS names the replacement's file, unchanged since the replacement started
        // and across its version read (the maintainer's round 2, item 2): its identity is taken once before the read, checked
        // against the start, and again after the read. An update landing in between leaves the version unknown.
        const observed = underRuntime ? { version: null, note: "the replacement runs under its script runtime, so the OS doesn't name its Claude's file" }
          : exe ? await versionOfRunningFile(exe, { executablePath: exe, startedAt: launched.startedAt }, (file) => this.io.readVersion(file), (path) => this.io.statFile(path))
          : { version: null, note: unbound ? `the launched process (pid ${launched.pid}, started ${launched.startedAt}) wasn't found by its pid and start time after its check, so no file is credited to it` : "the OS didn't name the replacement's file" };
        const version = observed.version;
        observedNote = observed.note ?? (version ? null : `${exe} --version couldn't be read`);
        recordLaunch(launched, observedNote ?? undefined, version);
      }
      return {
        ...report, outcome: "restarted", newProcess: { pid: launched.pid, startedAt: launched.startedAt },
        conversation: { ...report.conversation, observed: conversation.stored,
          rotation: conversation.state === "rotated_with_proof" ? { from: requested, to: conversation.stored!, proof: "process_bound" } : null,
          detail: conversation.detail },
        versions: { ...report.versions, observedAfter: { executable: exe, sameAsTarget, value: recordedVersion,
          detail: launchRecord.customScript ? customScriptAfterDetail(recordedVersion, exe, launchRecord, observedNote)
            : observedAfterDetail(recordedVersion, launchRecord, sameAsTarget, underRuntime) } },
        message: conversation.state === "unproven"
          ? "Restarted in place in the same pane; the replacement's conversation isn't proven yet (its first hook may still be on the way). Run --verify to read it again."
          : "Restarted in place on the same conversation and pane. --verify re-reads this evidence later.",
      };
    }
  }

  /** `chain`: every process of the pane's Claude chain, from the pane's own process to Claude. It counts as exited only when
   *  each one is gone (by pid and start time): a launcher shim can exit and leave the Claude it started running. */
  private async afterFailedStop(target: ClaudeRestartTarget, report: ClaudeRestartReport, chain: NativeProcessRow[],
    held: ClaudeRestartReport["paneHeld"], recoveryCommand: string, failure: string, progress: Progress,
    subject = "The original Claude"): Promise<ClaudeRestartReport> {
    const { pane: paneState, process: processState, alive } = await observeAfterStop(this.deps.tmux, this.listProcesses, target.sessionName, report.pane, chain);
    const observedAfterStop = { pane: paneState, process: processState,
      detail: `pane ${paneState}, original Claude ${processState === "partial" ? "partly running (a process of its chain exited, another still runs)" : processState}` } as const;
    const paneHeld = paneState === "gone" ? undefined : held;
    if (held) progress.paneHeld = paneHeld;
    const base = { ...report, recoveryCommand, observedAfterStop, ...(paneHeld ? { paneHeld } : {}) };
    if (processState === "running" && paneState === "present") return { ...base, outcome: "not_started", message: `${subject} is still running (observed): ${failure}` };
    if (processState === "exited") {
      return { ...base, outcome: "incomplete",
        remainingStep: paneState === "gone" ? "The seat's pane is gone and nothing replaced it. Resume the conversation in a new pane for this seat with the recovery command."
          : paneState === "unknown" ? `The seat's pane couldn't be read (its tmux server didn't answer), so it may still be there, held. Check it (rig capture ${target.sessionName}), then resume with the recovery command in that pane, or in a new pane if it's gone. Nothing was retried.`
          : "Resolve the pane, then resume with the recovery command. Nothing was retried.",
        message: `${subject} exited (observed), but the resume was not started: ${failure}` };
    }
    if (processState === "partial" || processState === "running") {
      // Some or all of the chain still runs (here with the pane gone or unread), a Claude among it perhaps: no resume is
      // offered beside it (the maintainer's item 9).
      const { recoveryCommand: _beside, ...rest } = base;
      return { ...rest, outcome: "native_unknown", couldNotSee: [...report.couldNotSee, `the seat's state after the stop (${observedAfterStop.detail})`],
        remainingStep: `Process ${alive.join(", ")} of the original Claude's chain still ${alive.length === 1 ? "runs" : "run"}. Check the pane (rig capture ${target.sessionName}) and stop ${alive.length === 1 ? "it" : "them"} before resuming the conversation: a resume beside a running Claude puts two on it. Nothing was retried.`,
        message: `The stop did not complete as expected and the seat's state is not fully known: ${failure}` };
    }
    // The original chain's state is unknown: it may still run, so no resume is offered beside it.
    const { recoveryCommand: _unknown, ...unseen } = base;
    return { ...unseen, outcome: "native_unknown", couldNotSee: [...report.couldNotSee, `the seat's state after the stop (${observedAfterStop.detail})`],
      remainingStep: UNOBSERVED_STEP(target.sessionName),
      message: `The stop did not complete as expected and the seat's state is not fully known: ${failure}` };
  }

  /** The other Claude seats, which this restart leaves running. Each one's config dir is read from its own Claude's
   *  environment (unknown when its pane's Claude can't be found or read), and its auth reference is compared by name. */
  private async siblings(nodeId: string, rows: NativeProcessRow[], configDir: string | null,
    auth: { label: string; kind: string } | null, reads?: ClaudeSiblingReads): Promise<ClaudeSiblingReport[]> {
    // A fleet plan's reads, shared across its seats' plans: each sibling's pane and its Claude's config dir are read once
    // per fleet plan. Without them (a single-seat plan or restart), every read is made here, as before.
    const once = <K, V>(cache: Map<K, Promise<V>> | undefined, key: K, read: () => Promise<V>): Promise<V> => {
      if (!cache) return read();
      let pending = cache.get(key);
      if (!pending) { pending = read(); cache.set(key, pending); }
      return pending;
    };
    const seats = this.deps.db.prepare(`SELECT n.id, n.logical_id, b.tmux_session, b.tmux_pane FROM nodes n
      LEFT JOIN bindings b ON b.node_id = n.id WHERE n.runtime = 'claude-code' AND n.id != ? ORDER BY n.logical_id`).all(nodeId) as
      Array<{ id: string; logical_id: string; tmux_session: string | null; tmux_pane: string | null }>;
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    const reports: ClaudeSiblingReport[] = [];
    for (const seat of seats) {
      let dir: ClaudeSiblingReport["configDir"] = "unknown";
      const pane = seat.tmux_pane;
      const panePid = pane ? await once(reads?.panePid, pane, () => this.deps.tmux.getPanePid(pane).catch(() => null)) : null;
      // The pane's Claude: a process named claude whose ancestors reach the pane's process.
      const claude = panePid ? rows.find((row) => /^claude/i.test(executableBase(row)) && (() => {
        for (let at: NativeProcessRow | undefined = row, hops = 0; at && hops < 8; at = byPid.get(at.ppid), hops++) if (at.pid === panePid) return true;
        return false;
      })()) : undefined;
      // By pid and start time: a pid reused during the plan is another process.
      const theirDir = claude ? await once(reads?.configDir, `${claude.pid}:${claude.startedAt ?? ""}`,
        () => this.io.readConfigDir(claude.pid).catch(() => undefined)) : undefined;
      if (theirDir !== undefined) dir = theirDir === configDir ? "same" : "different";
      let theirs: ReturnType<ClaudeRestartIo["authReference"]> | undefined;
      try { theirs = this.io.authReference(seat.id); } catch { theirs = undefined; }
      const sameAuth: ClaudeSiblingReport["auth"] = theirs === undefined ? "unknown" : !theirs && !auth ? "none"
        : theirs && auth && theirs.label === auth.label && theirs.kind === auth.kind ? "same" : "different";
      reports.push({ logicalId: seat.logical_id, sessionName: seat.tmux_session, configDir: dir, auth: sameAuth,
        effect: `Not restarted; its process, pane and conversation are untouched.${dir === "same" ? ` It shares the config dir ${configDir ?? "(Claude's default)"}, which this restart doesn't change.` : ""}` });
    }
    return reports;
  }

  private activity(nodeId: string): ClaudeRestartReport["activity"] {
    const state = this.deps.activity?.getSeatState(nodeId) ?? null;
    if (!state) return { state: "unknown", needsInput: null, detail: "No activity evidence for this seat." };
    const decided = state.decidedBy ? ` (decided by ${state.decidedBy})` : "";
    if (state.needsInput.count > 0) return { state: "needs_input", needsInput: state.needsInput.count, detail: `${state.needsInput.reason ?? "Waiting for input"}${decided}: restarting ends that prompt unanswered.` };
    if (state.activity === "working") return { state: "working", needsInput: state.needsInput.count, detail: `Mid-turn${decided}: restarting interrupts the turn.` };
    if (state.activity === "idle-at-prompt") return { state: "idle", needsInput: state.needsInput.count, detail: `Idle at the prompt${decided}.` };
    return { state: "unknown", needsInput: state.needsInput.count, detail: `Activity is "${state.activity}"${decided}.` };
  }

  private persist(event: RigEvent): void {
    let persisted: PersistedEvent | null = null;
    this.deps.db.transaction(() => { persisted = this.deps.eventBus.persistWithinTransaction(event); })();
    if (persisted) this.deps.eventBus.notifySubscribers(persisted);
  }
}

// -- helpers --

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

/** The launch paths that don't record a launch yet (see claude-launch-record.ts). */
const UNRECORDED_LAUNCHES = " (it started before OpenRig recorded launches, outside OpenRig, or through a handover or a legacy node's restore, which don't record one yet)";

const CUSTOM_SCRIPT_NOTE = ": a custom launcher script, whose own choice of Claude is kept; its version is what it reports in the seat's environment (the running Claude's), a prediction until the replacement's own file is read, and the relaunch runs it rather than bypassing it";

/** What the replacement's version is, kept apart from the target's prediction: recorded at its launch only when it was
 *  started from the target file whose version was read, unchanged since. */
function observedAfterDetail(version: string | null, launch: Observed["launchRecord"], sameAsTarget: boolean | null, underRuntime: boolean): string {
  const file = underRuntime ? "The replacement runs under its script runtime (node), so its own file isn't compared with the target." 
    : sameAsTarget === false ? "The OS names another file for the replacement than the target." : "";
  // A wrapper's stamp is the wrapper's: a Claude it selects that is replaced between the read and the launch isn't seen.
  const wrapper = launch.customScript ? " The file stamped is the custom launcher script; a change to the Claude it selects isn't seen." : "";
  if (version) return `Recorded at its launch: it was started from ${launch.executable}, whose --version read ${version} just before, unchanged since.${wrapper}${file ? ` ${file}` : ""}`;
  if (!launch.version) return `The target's version couldn't be read, so the replacement's stays unknown.${file ? ` ${file}` : ""}`;
  if (sameAsTarget === false && !launch.customScript) return `The OS names another file for the replacement than the target, so the target's version (${launch.version}) isn't credited to it.`;
  return `The target file changed between reading its version and the launch, so ${launch.version} isn't credited to the replacement.${file ? ` ${file}` : ""}`;
}

/** After a custom launcher script's relaunch: the version of the file the OS names for the replacement, never the
 *  script's own answer, which was a prediction. */
function customScriptAfterDetail(version: string | null, exe: string | null, launch: Observed["launchRecord"], note: string | null): string {
  const predicted = launch.version ? `The custom launcher script predicted ${launch.version}.` : "The custom launcher script's answer couldn't be read.";
  return version ? `${exe} --version, the file the OS names for the replacement, unchanged since it started. ${predicted}`
    : `The replacement's own file couldn't be read (${note}), so its version stays unknown. ${predicted} That is a prediction, not what ran.`;
}

/** A Claude a launcher shim started under the verified one, by its executable only: a Claude executable, or node
 *  running Claude Code's own entry script. A hook (the bridge's waiter), an MCP or plugin server under ~/.claude, or any
 *  other child whose arguments merely mention claude is Claude's child, not another Claude, and isn't waited on. rig
 *  doctor's live read of a seat's rig takes a Claude Code seat's agent by this rule, and also by two node forms it doesn't
 *  take yet (nodeRunsClaude, seat-rig-cli-report.ts). */
export function runsClaude(row: NativeProcessRow): boolean {
  const argv = processArgv(row.command);
  if (argv[0] && commandNamesClaude(argv[0])) return true;
  return executableBase(row) === "node" && /(?:^|\/)(?:@anthropic-ai\/)?claude-code\/cli\.m?js$/.test(argv[1] ?? "");
}

/** A Claude launcher above the native process: claude itself, or node running Claude's entry script. */
function isClaudeLauncher(row: NativeProcessRow): boolean {
  const name = executableBase(row);
  return /^claude/i.test(name) || (name === "node" && processArgv(row.command).some((arg) => /claude/i.test(arg)));
}

/** Whether the replacement's arguments carry an OpenRig setting: its hook bridge hooks. Null when a --settings value is a
 *  file (a large or unchanged settings value goes by file): its contents aren't in argv. */
function emittedSetting(argv: string[], name: string): boolean | null {
  const values = argv.flatMap((arg, at) => arg === "--settings" ? [argv[at + 1] ?? ""] : arg.startsWith("--settings=") ? [arg.slice("--settings=".length)] : []);
  if (values.some((value) => !value.trimStart().startsWith("{"))) return null;
  if (name !== "hook_bridge") return null;
  return values.some(value => {
    try {
      const events = JSON.parse(value)?.hooks;
      return events && Object.values(events).some(groups => Array.isArray(groups)
        && groups.some(group => Array.isArray(group?.hooks) && group.hooks.some(isHookBridgeHook)));
    } catch { return false; }
  });
}

export function defaultClaudeRestartIo(db: BetterSqlite3.Database): ClaudeRestartIo {
  const base = defaultInPlaceRestartIo();
  return {
    readProcess: (pid) => base.readProcess(pid),
    captureLaunch: (pid, executable) => captureClaudeContinuation(pid, executable),
    resolveLauncher: async ({ pid, argv, executablePath, typed, lookedUpBy }) => {
      const launch = await readNativeProcessLaunch(pid).catch(() => null);
      const cwd = (await base.readProcess(pid).catch(() => null))?.cwd ?? null;
      const found = resolveClaudeLauncher({ argv: launch?.argv ?? argv, env: launch?.env ?? null, cwd, executablePath, typed, lookedUpBy });
      const at = found.launcher ?? found.file;
      const now = at ? claudeLauncherTarget(at) : null;
      return reconstructedLauncher(found, now);
    },
    launcherTarget: claudeLauncherTarget,
    readVersion: claudeVersion,
    readEnvironment: async (pid) => (await readNativeProcessLaunch(pid).catch(() => null))?.env ?? null,
    readConfigDir: async (pid) => {
      const launch = await readNativeProcessLaunch(pid).catch(() => null);
      return launch ? launch.env["CLAUDE_CONFIG_DIR"] ?? null : undefined;
    },
    statFile: (path) => { try { const st = fs.statSync(path); return { ctimeMs: st.ctimeMs, ino: st.ino, size: st.size }; } catch { return null; } },
    authReference: (nodeId) => {
      try {
        const ref = readClaudeSeatTokenRef(db, nodeId);
        return ref ? { label: ref.label, kind: ref.kind === "api-key" ? "api_key" : "subscription_token", tokenFile: ref.tokenFile } : null;
      } catch { return null; }
    },
  };
}

/** The file a launcher selects now, and whether it is a custom script (#3766). */
function claudeLauncherTarget(launcher: string): { target: string; customScript: boolean } | null {
  const target = launcherTarget(launcher);
  return target ? { target, customScript: isCustomLauncherScript(target) } : null;
}

/** A launcher reconstructed from a running Claude's own command line and PATH: never `retained`, and the plan says so. */
export function reconstructedLauncher(found: { launcher: string | null; file?: string | null; how: string }, now: { target: string; customScript: boolean } | null): ClaudeLauncherEvidence {
  if (!found.launcher) {
    // Only the file the running Claude runs: relaunching it keeps its version, and an update the installation's launcher
    // would select now can't be seen.
    return found.file && now
      ? { launcher: null, retained: false, target: now.target, detail: `it couldn't be established: ${found.how}; the relaunch runs ${now.target}, the running Claude's own file` }
      : { launcher: null, retained: false, target: null, detail: `the launcher couldn't be reconstructed: ${found.how}` };
  }
  if (!now) return { launcher: found.launcher, retained: false, target: null, detail: `reconstructed as ${found.launcher} (${found.how}), but it isn't an executable file now` };
  return { launcher: found.launcher, retained: false, target: now.target, customScript: now.customScript,
    detail: `reconstructed now from the running Claude (${found.how}); OpenRig didn't record its launch, so this is a reconstruction. It selects ${now.target} now${now.customScript ? CUSTOM_SCRIPT_NOTE : ""}` };
}

/** Whether `row` is the pane's foreground process holding `token`: in the foreground process group of the pane's own
 *  process, at or beneath it, and naming the conversation. */
function paneForegroundHolds(rows: NativeProcessRow[], panePid: number, row: NativeProcessRow, token: string): boolean {
  const root = rows.find((candidate) => candidate.pid === panePid);
  if (!root?.tpgid || root.tpgid <= 0 || row.pgid !== root.tpgid || claudeCommandSessionToken(row) !== token) return false;
  const byPid = new Map(rows.map((candidate) => [candidate.pid, candidate]));
  for (let at: NativeProcessRow | undefined = row, hops = 0; at && hops <= rows.length; at = byPid.get(at.ppid), hops++) {
    if (at.pid === panePid) return true;
  }
  return false;
}
