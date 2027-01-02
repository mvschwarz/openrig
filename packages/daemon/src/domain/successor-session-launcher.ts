import { ActivityGrantStore } from "./activity-grants.js";
import { ulid } from "ulid";
import { SEAT_ENV_KEYS_VAR, diffSeatEnvKeys, parseSeatEnvKeys, seatEnvLaunchVars, type SeatEnv } from "./seat-env.js";
import { SEAT_NODE_ENV, SEAT_PROJECT_DIR_ENV, claudeSideloadRemovedEnv } from "./claude-core-plugin-env.js";
import { durableNodeExecutable } from "./durable-node-executable.js";
import { launchDirEnv, recordSeatFolderEnvInSession, seatFolderEnvWarning } from "./seat-launch-environment.js";
import type { PaneTerminal, SeatEnvironmentReconciliation, TmuxAdapter } from "../adapters/tmux.js";
import type { DiscoveryRepository } from "./discovery-repository.js";
import type { RuntimeHint } from "./discovery-types.js";
import type { RuntimeAdapter, NodeBinding, ReadinessResult, ForkSource } from "./runtime-adapter.js";
import { isAttentionRequiredReadinessCode } from "./runtime-adapter.js";
import { CommunityHarnessRuntimeAdapter, communityHarnessAdapter, launchedCommunityHarness, type LaunchedCommunityHarness } from "../adapters/community-harness-runtime-adapter.js";
import type { FirstInputPassed } from "./community-harness-first-input.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";
import type { TmuxOptionDefaultsApplier } from "./tmux-option-defaults.js";
import { isShellForeground } from "./shell-classifier.js";
import { resolveReadinessTimeoutMs } from "./readiness-timeout.js";
import { describeFailedLaunchScreen, describeUnrunLaunch, withUnrunLaunch } from "./unrun-launch.js";
import { SettingsStore } from "./user-settings/settings-store.js";
import { terminatePaneInPlace, type PaneTerminationResult } from "./pane-cutover.js";
import { verifyPaneEmptyShell, type NativeProcessLister } from "./native-process-lineage.js";
import type { readWindowsConsoleProcesses } from "./windows-process-facts.js";

/** #5222: a successor's login profile that reads the terminal can take the typed launch line (the failed-start diagnosis). */
const LOGIN_PROFILE_MAY_TAKE_LAUNCH = "The successor's shell is a login shell, which runs its profile before OpenRig types the launch line: "
  + "a profile that reads the terminal (a prompt, or a read) can take that line as its input.";

/**
 * OPR.0.4.3.04 — the explicit successor-creation seam for the seat-handover
 * full-cycle composer (IMPL-SPEC §2.1b; resolves the rev1-dual BLOCKING B1).
 *
 * It creates an UNMANAGED, discoverable tmux successor for a non-discovered
 * handover source (fresh), routes it through REAL runtime startup so it becomes
 * a LIVE, READY agent (not a bare shell), records it as an ACTIVE discovery
 * candidate, and returns that candidate + the captured launch resume token so
 * the composer can route it through the EXISTING discovered->commit rebind path.
 * It deliberately does NOT `registerClaimedSession`/`upsertBinding` — the
 * session stays unmanaged until the handover `commit` claims it, so the
 * departing seat's binding is never touched before successor readiness.
 *
 * B1 (rev1-dual fix): the successor is launched through the runtime adapter's
 * `launchHarness` + readiness poll — the SAME startup/readiness primitives
 * `StartupOrchestrator` drives — WITHOUT the ahead-of-commit managed-session
 * registration those `StartupOrchestrator.startNode` bookkeeping steps would
 * require (updateStartupStatus / node_startup_context / updateResumeToken by
 * sessionId all need a registered session row). Driving the adapter primitives
 * directly is how we make the successor a live agent while keeping it unmanaged
 * until commit. Any launch/readiness failure UNWINDS the created session and
 * leaves the original binding intact (commit never runs).
 *
 * Why not `NodeLauncher.launchNode`: it refuses a bound node and, on success,
 * registers a managed session + binding in the same transaction — which would
 * trip `successor_already_managed` in the commit path. This seam creates a
 * DISTINCT unmanaged session instead.
 */
export interface SuccessorNode {
  id: string;
  runtime: string | null;
  cwd: string | null;
  /** #3245: `launch.claude_sideload` as the handover or switch read it, for the successor's pane and launch. */
  claudeSideload: boolean;
  /** OPR.0.4.8.3 Seam B: the departing seat's PERSISTED resolved launch posture —
   *  the successor is a CONTINUITY edge of the same seat, so its policy posture
   *  carries (populated by the caller from node provenance; absent = env decision). */
  launchPosture?: "floor" | "full_bypass" | "auto";
  nonInterruptive?: boolean;
  kernelAuthority?: boolean;
  teamPermissionDefault?: boolean;
  automaticPermissionFallback?: import("./native-permission-selection.js").AutomaticPermissionFallback;
  claudePermissions?: import("./claude-permission-rules.js").ClaudePermissionRules;
  claudeAutoMode?: import("./claude-auto-mode.js").ClaudeAutoModeChoice;
  claudeDeniedMcpServers?: import("./claude-denied-mcp-servers.js").ClaudeDeniedMcpServersChoice;
  claudeMcp?: import("./claude-mcp.js").ClaudeMcp;
  codexPermissions?: import("./codex-member-permissions.js").CodexMemberPermissions;
  permissionMode?: string;
  /** The member's permission-policy reference (nodes.permission_policy): SEAT_FOLDER_ENV_NAMES includes
   *  OPENRIG_PERMISSION_POLICY, so omitting it here clears the override on handover instead of carrying it over.
   *  Populated by the caller from node provenance; absent = no override. */
  permissionPolicy?: string | null;
  /** The member's logical ID (nodes.logical_id). node-launcher.ts already sets OPENRIG_AGENT_LOGICAL_ID on an
   *  ordinary launch; the scoped POSIX/tmux launch clears its environment before exporting the selected
   *  values, so a successor cannot rely on inheriting the departing occupant's copy — it must be carried here
   *  too, for both a seat handover and a staged runtime switch. Populated by the caller from node provenance. */
  logicalId?: string | null;
  /** A Claude seat on the kernel or team default with no choice of its own launches with no permission flag, so Claude's
   *  own order decides (NativePermissionStore's claudeNativeDefault). The successor keeps it, or it launches at the floor. */
  claudeNativeDefault?: boolean;
  /** 0.5.2-07 model fidelity: the seat's SPEC-pinned model (nodes.model). The successor is a continuity
   *  edge of the same seat, so its launch must READ THE SPEC — a launch path that drops it makes the
   *  running topology drift from the founder-designed one. Populated by the caller from node provenance;
   *  absent → the adapter emits no model flag (unchanged for legacy/unpinned seats). */
  model?: string | null;
  /** #75: the seat's effort, from the shared resolver (OPR.0.7.0.7 seat-effort.ts). Carried to successor launch. */
  effort?: string | null;
  /** The successor keeps the seat's session-scoped Claude Advisor. */
  advisor?: string | null;
  /** 0.5.2-07 A4-profile: the seat's SPEC-pinned codex config profile (nodes.codex_config_profile).
   *  Same continuity rationale as model — populated by the caller from node provenance; absent → the
   *  adapter emits no -p flag (unchanged for legacy/unpinned seats). */
  codexConfigProfile?: string | null;
  codexRebuildPermissions?: import("./codex-rebuild-permissions.js").CodexPermissionEnvelope;
  codexGuidance?: import("./codex-guidance-budget.js").CodexGuidanceObservation;
  /** The seat's declared launch environment (its rig's `env:` with the member's over it). The
   *  successor is the same seat, so it gets the same environment; absent = none declared. */
  seatEnv?: SeatEnv;
  /** Set when the seat loads the openrig-core plugin: its launch project, handed to the successor as OPENRIG_SEAT_PROJECT_DIR
   *  (and, for a Codex seat, with OPENRIG_NODE). */
  seatProjectDir?: string;
  /** OPR.0.7.0.9: the seat's own launch additions (copies in its seat storage), populated by the caller. The successor
   *  is the same seat, so its launch passes them as an original launch does; absent = none. */
  launchAdditions?: import("./seat-launch-additions.js").SeatLaunchAdditions;
  launchWrapper?: readonly string[];
}

/** Slice 16: what a staged runtime-switch successor's launch adds to an ordinary successor launch. */
export interface StagedLaunch {
  canonicalSession: string;
  /** Target materials (seat storage, projection, pre-launch files), before the harness starts; returns notes. */
  prepare: (binding: NodeBinding, adapter: RuntimeAdapter) => Promise<string[]>;
  binding?: Partial<Pick<NodeBinding, "seatSkillsRoot" | "claudeManagedBlockFile" | "runtimeSwitchFrom" | "runtimeSwitchAllow" | "claudeForkFrom" | "accountHome" | "accountToken" | "roleMcpEntries">>;
  /** #4719: the successor's first turn, composed from prepare's notes. A community harness whose preset declares
   *  first_input gets it at launch (OPENRIG_FIRST_INPUT); other runtimes never call it. */
  firstInputText?: (notes: string[]) => string;
}

export type SuccessorLaunchResult =
  | {
      ok: true;
      firstInput?: FirstInputPassed;
      discoveredId: string;
      activityGrantId?: string;
      tmuxSession: string;
      tmuxPane: string;
      resumeToken?: string;
      resumeType?: string;
      /** A community harness's conversation reported by its launcher, or named by OpenRig and passed to it. Absent for a
       *  token read from the runtime itself (a built-in's, or Pi RPC's session file). */
      resumeProvenance?: "launcher" | "passed";
      /** The community harness this successor was launched for, with its preset's runner and hook declarations at launch. */
      communityHarness?: LaunchedCommunityHarness;
      appliedLaunch?: AppliedLaunchObservation;
      /** The executable the launch ran and whether it is a #! script (Claude: a managed launch's frozen one, or a classic
       *  continuation's verified launch path; #2341). */
      launchedExecutable?: { path: string; isScript: boolean };
      /** How the departing occupant ended at the cutover: through its own shutdown (or nothing was left running), or by a
       *  signal: one it doesn't handle, KILL after the window, or the pane-level stop when its own exit couldn't be
       *  confirmed (#3901). `retireeExitDetail` says which, in a sentence. */
      retireeExit: "graceful" | "forced";
      retireeExitDetail?: string;
      /**
       * OPR.0.4.6.02 S1 — non-fatal tmux option-default warnings from the
       * fresh successor's launch (mouse/status/clipboard). Present only when
       * an option-set degraded; omitted (undefined) on the clean path so the
       * shape stays byte-compatible with pre-02 successors.
       */
      warnings?: string[];
      /** #3253: the handover went ahead without the seat's requested process limit (the request stays stored). */
      processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice;
    }
  | {
      ok: false;
      code: string;
      firstInput?: FirstInputPassed;
      step: "create_successor" | "resolve_pane" | "start_agent";
      message: string;
      /** True once the predecessor process has been replaced in its pane. */
      replacementStarted: boolean;
      /** The pane the successor was being started in, once it is resolved (start_agent failures). */
      tmuxPane?: string;
      /** True when the harness launch was sent into the pane and only readiness failed (#2985): the successor may
       * still come up there, and it is not adopted. */
      successorLaunched?: boolean;
      /** #2985: with successorLaunched, the resume token the launch generated (never logged), so a recovery can prove the
       *  pane's process is exactly this launch, and how the retiree ended before it. */
      resumeToken?: string;
      resumeType?: string;
      retireeExit?: "graceful" | "forced";
      retireeExitDetail?: string;
      launchedExecutable?: { path: string; isScript: boolean };
      /** With successorLaunched, what the launch applied, so a recovery commits it with the successor's generation. */
      appliedLaunch?: AppliedLaunchObservation;
      /** #3253: the respawned pane went on without the seat's requested process limit before this failure. */
      processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice;
      /** #3915: warnings this handover raised before a failure after its respawn (launch preflight, an unreadable
       *  environment marker, the respawn's own), as a successful one reports them. */
      warnings?: string[];
    };

/** A Windows pane's loader gets up to 20 tries, 500 ms apart, to start its shell, and no try starts after ten seconds:
 *  one try reads the process table up to twice, and each read can take seconds. */
const WINDOWS_BLANK_SHELL_ATTEMPTS = 20;
const WINDOWS_BLANK_SHELL_POLL_MS = 500;
const WINDOWS_BLANK_SHELL_WAIT_MS = 10_000;

export class SuccessorSessionLauncher {
  private tmuxAdapter: TmuxAdapter;
  private discoveryRepo: DiscoveryRepository;
  private sessionEnv: Record<string, string | undefined>;
  private runtimeSessionEnv: Record<string, Record<string, string | undefined>>;
  private newId: () => string;
  private runtimeAdapters: Record<string, RuntimeAdapter>;
  private readinessTimeoutMs: number | undefined;
  private readinessSettings: Pick<SettingsStore, "resolveOne">;
  private sleep: (ms: number) => Promise<void>;
  private tmuxOptionDefaults: TmuxOptionDefaultsApplier | null;
  private exitPollMs: number;
  private exitTimeoutMs: number;
  private listProcesses: NativeProcessLister | undefined;
  private consoleProcesses: typeof readWindowsConsoleProcesses | undefined;

  constructor(
    tmuxAdapter: TmuxAdapter,
    discoveryRepo: DiscoveryRepository,
    opts: {
      sessionEnv?: Record<string, string | undefined>;
      /** Extra env for one runtime only, merged over sessionEnv (see NodeLauncher). */
      runtimeSessionEnv?: Record<string, Record<string, string | undefined>>;
      newId?: () => string;
      /** Runtime adapters keyed by runtime, used to launch + ready-probe the
       *  successor agent. Absent → a fresh successor cannot be launched. */
      runtimeAdapters?: Record<string, RuntimeAdapter>;
      /** Explicit readiness timeout in ms; otherwise use the runtime setting. */
      readinessTimeoutMs?: number;
      readinessSettings?: Pick<SettingsStore, "resolveOne">;
      /** Injectable sleep (tests). */
      sleep?: (ms: number) => Promise<void>;
      /**
       * OPR.0.4.6.02 S1 — the SHARED tmux option-defaults applier. A FRESH
       * successor is a new operator/agent seat (same launch-only class as
       * NodeLauncher), so it gets the same mouse/status/clipboard defaults on
       * its just-created session. Omitted → option application is skipped.
       */
      tmuxOptionDefaults?: TmuxOptionDefaultsApplier;
      /** Cutover retiree-exit poll interval + total bounded timeout (per graceful/forced phase). */
      exitPollMs?: number;
      exitTimeoutMs?: number;
      /** The process table the retiree's own exit is read from (tests); the OS's by default. */
      listProcesses?: NativeProcessLister;
      /** Which processes share a Windows pane's console (tests); the OS's by default. */
      consoleProcesses?: typeof readWindowsConsoleProcesses;
    } = {},
  ) {
    this.tmuxAdapter = tmuxAdapter;
    this.discoveryRepo = discoveryRepo;
    this.sessionEnv = opts.sessionEnv ?? {};
    this.runtimeSessionEnv = opts.runtimeSessionEnv ?? {};
    this.newId = opts.newId ?? ulid;
    this.runtimeAdapters = opts.runtimeAdapters ?? {};
    this.readinessTimeoutMs = opts.readinessTimeoutMs;
    this.readinessSettings = opts.readinessSettings ?? new SettingsStore();
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.tmuxOptionDefaults = opts.tmuxOptionDefaults ?? null;
    this.exitPollMs = opts.exitPollMs ?? 100;
    this.exitTimeoutMs = opts.exitTimeoutMs ?? 3_000;
    this.listProcesses = opts.listProcesses;
    this.consoleProcesses = opts.consoleProcesses;
  }

  /**
   * Create the unmanaged successor tmux session, launch it into a LIVE agent,
   * and record it as an active discovery candidate. The candidate satisfies the
   * discovered->commit guards: active (upsert sets status='active'), distinct
   * name, matching runtime hint, unmanaged (no binding/session claims it),
   * tmux-present (just created). The returned resume token (if any) is the
   * launch-scraped token the composer persists at commit (B2 for fresh).
   */
  async createSuccessor(input: {
    node: SuccessorNode;
    departingSessionName: string;
    firstInputText?: string;
    occupantGeneration?: string | null;
    /** Synchronous physical-cutover observer; runs after the retiree is proven gone and before respawn. */
    onReplacementStarted?: () => void;
    /** OPR.0.5.5.5 fork source: the successor launches as a NATIVE FORK of this
     *  resolved id (adapter forkSource seam) — it carries the incumbent's
     *  conversation from its first byte; the returned resume token is the NEW
     *  post-fork token, never the parent's. Absent → a plain fresh launch. */
    forkSource?: ForkSource;
  }): Promise<SuccessorLaunchResult> {
    // CUTOVER MODEL (plan 411c43de): a SEAT = one durable tmux session; the successor takes over the
    // retiree's EXACT pane via respawn-pane, so the canonical session name is PRESERVED (no -h shuffle)
    // and native scrollback survives — predecessor history stays above the successor boot (the money
    // proof). The retiree exits in place; its provider session file is the durable wake target, so the
    // new unwind invariant is that a failed successor NEVER destroys that recoverable state.
    const departingSession = input.departingSessionName;
    const declaredEnv = input.node.seatEnv ?? {};

    // OpenRig identity env mirrors NodeLauncher.launchNode's pattern so the successor self-identifies +
    // reports activity like a launched seat. OPENRIG_SESSION_NAME is the PRESERVED canonical name.
    const env = compactEnv({
      OPENRIG_NODE_ID: input.node.id,
      OPENRIG_SESSION_NAME: departingSession,
      OPENRIG_RUNTIME: input.node.runtime ?? undefined,
      ...this.sessionEnv,
      ...(input.node.runtime ? this.runtimeSessionEnv[input.node.runtime] : undefined),
      ...seatEnvLaunchVars(declaredEnv),
      ...(input.node.seatProjectDir ? { [SEAT_PROJECT_DIR_ENV]: input.node.seatProjectDir } : {}),
      // Selected Claude and Codex plugin hooks use this interpreter, as at launch (node-launcher.ts).
      ...(input.node.seatProjectDir && (input.node.runtime === "codex" || input.node.runtime === "claude-code") ? { [SEAT_NODE_ENV]: durableNodeExecutable() } : {}),
      // #3328: the folder the respawned pane starts in (its -c below), for every seat; it replaces the session's copy.
      ...launchDirEnv(input.node.cwd),
      OPENRIG_OCCUPANT_GENERATION: input.occupantGeneration ?? undefined,
      // SEAT_FOLDER_ENV_NAMES covers this name, so omitting it here would unset the session's copy instead of carrying it over.
      OPENRIG_PERMISSION_POLICY: input.node.permissionPolicy ?? undefined,
      OPENRIG_AGENT_LOGICAL_ID: input.node.logicalId ?? undefined,
    });
    const cwd = input.node.cwd ?? undefined;

    // 1. Resolve the DEPARTING session's active pane — the retiree's pane we take over. A probe throw or
    //    an empty result is a structured resolve_pane failure BEFORE any respawn, so the seat is wholly
    //    untouched (still the live retiree; nothing to recover).
    let pane: { id: string } | undefined;
    try {
      const panes = await this.tmuxAdapter.listPanes(departingSession);
      pane = panes.find((p) => p.active) ?? panes[0];
    } catch (err) {
      return {
        ok: false,
        code: "pane_probe_failed",
        step: "resolve_pane",
        replacementStarted: false,
        message: `Could not probe tmux panes for departing session "${departingSession}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!pane) {
      return {
        ok: false,
        code: "pane_unresolved",
        step: "resolve_pane",
        replacementStarted: false,
        message: `Could not resolve a tmux pane for departing session "${departingSession}".`,
      };
    }

    const guardedTarget = this.tmuxAdapter.deliveryGuard?.maybeTarget(input.node.id);
    if (this.tmuxAdapter.deliveryGuard && (guardedTarget?.session !== departingSession || guardedTarget.pane !== pane.id)) {
      return { ok: false, code: "pane_unresolved", step: "resolve_pane", replacementStarted: false,
        message: `The managed binding does not match pane "${pane.id}" of "${departingSession}"; no cutover was started.` };
    }

    // #3901: the pane's terminal (its session's immutable id and the tmux server), read as the pane is resolved, which
    // the cutover's effects are then held to: a replaced server reuses names and pane ids for other terminals.
    const terminal = this.tmuxAdapter.paneTerminal ? await this.tmuxAdapter.paneTerminal(pane.id) : undefined;
    if (terminal && terminal.sessionName !== departingSession) {
      return { ok: false, code: "pane_unresolved", step: "resolve_pane", replacementStarted: false,
        message: `Pane "${pane.id}" is no longer in "${departingSession}"; no cutover was started.` };
    }

    const binding = successorBinding(input.node, departingSession, pane.id, cwd, input.occupantGeneration);
    // The adapter is resolved before anything ends, and the launch uses exactly this one. With none, the launch would
    // refuse after the retiree had ended; it refuses here instead, with the retiree untouched.
    const adapter = this.adapterFor(input.node.runtime);
    if (!adapter) return { ok: false, code: "successor_runtime_unsupported", step: "create_successor", message: noAdapter(input.node.runtime), replacementStarted: false };
    let preflightWarnings: string[] = [];
    if (adapter.preflightLaunch) {
      try {
        const checked = await adapter.preflightLaunch(binding, input.forkSource ? { forkSource: input.forkSource } : undefined);
        if (!checked.ok) return { ok: false, code: "successor_preflight_failed", step: "create_successor",
          message: checked.error, replacementStarted: false };
        preflightWarnings = checked.warnings ?? [];
      } catch (error) {
        return { ok: false, code: "successor_preflight_failed", step: "create_successor",
          message: `Successor launch preflight threw: ${error instanceof Error ? error.message : String(error)}`, replacementStarted: false };
      }
    }

    // Without the previous marker, pass the declarations to this pane only; leave the saved session environment intact.
    let seatEnvironment: SeatEnvironmentReconciliation = { set: {}, remove: [] };
    let environmentWarning: string | undefined;
    try {
      const saved = await this.tmuxAdapter.getSessionEnv(departingSession, SEAT_ENV_KEYS_VAR);
      const previousKeys = parseSeatEnvKeys(saved);
      const { nextDeclaredKeys, remove, reconcile } = diffSeatEnvKeys(previousKeys, env);
      const pending = new Set([...previousKeys, ...nextDeclaredKeys]);
      seatEnvironment = {
        ...(pending.size > previousKeys.length ? { pendingKeys: [...pending].join(",") } : {}),
        set: { ...declaredEnv, ...reconcile, [SEAT_ENV_KEYS_VAR]: nextDeclaredKeys.join(",") }, remove,
      };
    } catch {
      // Keep the unreadable marker untouched so a later handover can still recover its previous keys.
      environmentWarning = `Could not read the previous launch environment for ${departingSession}; dropped environment keys may remain.`;
    }

    // #3253: the seat's scope is checked before the retiree is ended, so the respawn after it reuses that check. The
    // respawn runs in recovery mode: a limit never stops the handover after the retiree has ended (a scope failure late
    // in the path ends in a structured warning, logged only once it has gone on). The request stays stored.
    await this.tmuxAdapter.seatProcessLimitsRecoveryPlan?.(input.node.id);

    // 2. Terminate the retiree IN PLACE, then respawn the now-dead pane WITHOUT -k so native scrollback
    //    survives (respawn-pane -k CLEARS the pane history — verified on tmux 3.6a; that would defeat the
    //    money-proof). The swap: set remain-on-exit so the pane survives the exit → the retiree's own exit
    //    (#3901: Claude Code on TERM, Codex through /exit; also protects the provider session state the
    //    successor's resume depends on) → bounded-timeout KILL fallback (pinned degraded path) → the pane's
    //    shell ended → respawn-pane (no -k) on the dead pane.
    const inputTarget = this.tmuxAdapter.deliveryGuard ? input.node.id : pane.id;
    const terminated = await this.terminateRetiree(pane.id, inputTarget, input.node.runtime, terminal);
    if (!terminated.ok) {
      // retiree_not_terminated: the retiree was seen still running after KILL (or its pane never ended). A pane seen in
      // another tmux session or on another server (#3901) was left alone, and says so.
      return { ok: false, code: terminated.code ?? "retiree_not_terminated", step: "create_successor", message: terminated.message, replacementStarted: false };
    }
    input.onReplacementStarted?.();
    // #3870: the tmux session's copy of the seat-folder variables follows this successor, as `env` gives them to its pane,
    // so a later bare respawn (a Codex restart in place) or a new pane doesn't start from the retiree's folder. After the
    // retiree has ended, so a failed stop leaves the session as it was.
    const folderWarning = seatFolderEnvWarning(departingSession, await recordSeatFolderEnvInSession(this.tmuxAdapter, departingSession, env));
    // KI-14: the respawn command must be EXPLICIT. `respawn-pane` without a command re-runs the
    // pane's creation (or last-respawn) command — the default shell only for createSession panes.
    // Adopted/hand-recovered panes carry a full harness invocation there (`codex … resume
    // <old-token>`), which is exactly how the 2026-08-22 wave's "fresh" successors booted 14-day-old
    // contexts. An explicit shell also resets the pane's respawn default, self-healing the pane.
    // #5222: it starts as a login shell, as a fresh pane's does, so it reads the same startup files (a login profile that
    // sets PATH included) before the successor's launch is typed into it.
    const blankShell = (await this.tmuxAdapter.getDefaultShell()) ?? "/bin/sh";
    // #3245: a Claude successor with launch.claude_sideload off mustn't get CLAUDE_CODE_PLUGIN_DIRS from the session's
    // environment, which a launch with the setting on may have left there.
    const removeEnv = claudeSideloadRemovedEnv(input.node.runtime, input.node.claudeSideload);
    const respawned = await this.tmuxAdapter.respawnPane(inputTarget, blankShell, {
      cwd, env, processLimitsMode: "recovery", seatEnvironment, loginShell: true, ...(removeEnv.length ? { removeEnv } : {}),
    });
    if (!respawned.ok) {
      return {
        ok: false,
        code: (respawned as { code?: string }).code ?? "respawn_failed",
        step: "create_successor",
        replacementStarted: true,
        ...(folderWarning ? { warnings: [folderWarning] } : {}),
        message: `Could not respawn the successor into pane "${pane.id}" of "${departingSession}": ${(respawned as { message?: string }).message ?? "respawn-pane failed"}`,
      };
    }

    // KI-14: VERIFY the blank slate before any launch. The fresh contract is a verified blank shell
    // or a loud refusal — never a launch driven into a resumed harness that then gets committed as a
    // fresh successor. One bounded retry absorbs the shell's spawn latency. On failure the seat is
    // preserved (unwind invariant: never killSession) and no discovery candidate exists yet.
    // #3253: a failure from here on is after a respawn that may have gone on without the limit, so it carries the notice.
    const limitsNotice = respawned.processLimits ? { processLimits: respawned.processLimits } : {};
    // #3915: so do the warnings already raised. A failed handover is where an operator looks for them.
    const warnings = [...preflightWarnings, ...(environmentWarning ? [environmentWarning] : []),
      ...(folderWarning ? [folderWarning] : []), ...(respawned.warnings ?? [])];
    const warningsNotice = warnings.length ? { warnings } : {};
    // #5222: a login shell runs the seat's profile first, which can hold the foreground for a while (an initializer). That is the selected
    // shell still starting, not another occupant, so the check waits for it, bounded by the seat's readiness timeout.
    const startupBudgetMs = this.tmuxAdapter.isNativeWindows ? 0 : resolveReadinessTimeoutMs(this.readinessTimeoutMs, this.readinessSettings);
    const blank = await this.verifyPaneIsBlankShell(pane.id, blankShell, false, startupBudgetMs);
    if (!blank.ok) {
      return {
        ok: false,
        code: "successor_pane_not_blank",
        step: "create_successor",
        replacementStarted: true,
        ...limitsNotice, ...warningsNotice,
        message: `Fresh successor pane "${pane.id}" of "${departingSession}" is running "${blank.observed ?? "unknown"}" instead of a blank shell — refusing to launch into a non-blank pane. Its login profile may still be running something, or the pane's start command bakes in a harness invocation; look at the pane, then recreate it (or hand over with --source discovered:<id>) and retry.`,
      };
    }

    // Ghost-stage (e) re-key: the retiring occupant's seat-name-keyed stores are invalidated so the
    // successor never inherits a ghost. That call is made ATOMICALLY at SeatHandoverService.commit()
    // (inside the rebind tx, where the retiring + successor names are in scope), per the ghost-stage
    // contract — NOT here at the swap, so it commits together with the rebind. See occupant-invalidator.ts.

    // 3. Route the successor through REAL runtime startup (launchHarness send-keys + readiness) so it
    //    becomes a LIVE, READY agent in the reused pane BEFORE it can be committed. UNWIND INVARIANT:
    //    on ANY launch/readiness failure we do NOT killSession the preserved seat — that would destroy
    //    the retiree's recoverable state. We return the structured failure; commit never runs, so the binding is
    //    not repointed. When the harness launch was already sent and only readiness failed, the pane is NOT left as
    //    a bare shell: the successor may still come up there, unadopted (#2985). The failure says so, so the caller
    //    can tell the operator that a retry would end it.
    // A community harness's successor records the harness and its preset's runner declaration as launched (at commit).
    const communityHarness = launchedCommunityHarness(adapter);
    const started = await this.startAgent(input.node, departingSession, pane.id, cwd, input.forkSource, input.occupantGeneration, undefined, binding, adapter, input.firstInputText);
    warnings.push(...(started.notes ?? []));
    if (!started.ok) {
      return { ok: false, code: started.code, step: "start_agent", message: started.message, replacementStarted: true,
        ...(started.firstInput ? { firstInput: started.firstInput } : {}),
        tmuxPane: pane.id, ...limitsNotice, ...(warnings.length ? { warnings } : {}), ...(started.launched ? { successorLaunched: true, retireeExit: terminated.path, retireeExitDetail: terminated.detail,
          ...(started.resumeToken ? { resumeToken: started.resumeToken, resumeType: started.resumeType } : {}),
          ...(started.launchedExecutable ? { launchedExecutable: started.launchedExecutable } : {}),
          ...(started.appliedLaunch ? { appliedLaunch: started.appliedLaunch } : {}) } : {}) };
    }

    const discovered = this.discoveryRepo.upsertDiscoveredSession({
      tmuxSession: departingSession,
      tmuxPane: pane.id,
      // The hint equals the node's own runtime, so the commit-path runtime check always matches; null
      // runtime records as "unknown" (which the check skips).
      runtimeHint: (input.node.runtime ?? "unknown") as RuntimeHint,
      confidence: "high",
      cwd: input.node.cwd ?? undefined,
    });

    return {
      ok: true,
      discoveredId: discovered.id,
      tmuxSession: departingSession,
      tmuxPane: pane.id,
      resumeToken: started.resumeToken,
      resumeType: started.resumeType,
      ...(started.resumeProvenance ? { resumeProvenance: started.resumeProvenance } : {}),
      ...(communityHarness ? { communityHarness: { ...communityHarness, ...(started.launchResultFile ? { launchResultFile: started.launchResultFile } : {}) } } : {}),
      ...(started.firstInput ? { firstInput: started.firstInput } : {}),
      appliedLaunch: started.appliedLaunch,
      ...(started.launchedExecutable ? { launchedExecutable: started.launchedExecutable } : {}),
      ...(started.activityGrantId ? { activityGrantId: started.activityGrantId } : {}),
      retireeExit: terminated.path,
      retireeExitDetail: terminated.detail,
      ...(warnings.length ? { warnings } : {}),
      ...limitsNotice,
    };
  }

  /**
   * Slice 16 (from #1214 by Aschenbath): start a runtime switch's successor in its own staging session, beside the
   * seat's current occupant, which keeps the seat. It carries the seat's canonical session name and a reserved
   * generation; no session, binding or tenure is registered, so it has no authority until the switch commits. Its
   * target materials are prepared first, then it is launched fresh (no native history crosses runtimes) and waited
   * on until ready. A staged Claude fork uses the same launch boundary with a native parent.
   * The caller retires the staging session on any failure.
   */
  async stageSuccessor(input: {
    node: SuccessorNode;
    stagingSession: string;
    canonicalSession: string;
    occupantGeneration: string;
    onPaneCreated: (pane: string) => void;
    staged: Omit<StagedLaunch, "canonicalSession">;
    forkSource?: ForkSource;
    stagingEnv?: Record<string, string>;
  }): Promise<{ ok: true; firstInput?: FirstInputPassed; activityGrantId?: string; tmuxPane: string; resumeToken?: string; resumeType?: string; launchResultFile?: string; appliedLaunch?: AppliedLaunchObservation; notes?: string[];
      resumeProvenance?: "launcher" | "passed";
      recheckReady?: () => Promise<ReadinessResult>;
      finishFork?: (committed?: NodeBinding) => void;
      /** #3253: the staged successor started without the seat's requested process limit (the request stays stored). */
      processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice }
    | { ok: false; code: string; message: string; notes?: string[];
      /** #3253: the staging session went on without the seat's requested process limit before this failure. */
      processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice }> {
    const env = compactEnv({
      OPENRIG_NODE_ID: input.node.id,
      OPENRIG_SESSION_NAME: input.canonicalSession,
      OPENRIG_RUNTIME: input.node.runtime ?? undefined,
      ...this.sessionEnv,
      ...(input.node.runtime ? this.runtimeSessionEnv[input.node.runtime] : undefined),
      ...seatEnvLaunchVars(input.node.seatEnv ?? {}),
      ...(input.node.seatProjectDir ? { [SEAT_PROJECT_DIR_ENV]: input.node.seatProjectDir } : {}),
      ...(input.node.seatProjectDir && (input.node.runtime === "codex" || input.node.runtime === "claude-code") ? { [SEAT_NODE_ENV]: durableNodeExecutable() } : {}),
      ...launchDirEnv(input.node.cwd),
      OPENRIG_OCCUPANT_GENERATION: input.occupantGeneration,
      // Same reasoning as createSuccessor: omitting it here would let a runtime switch copy the
      // absence onto the canonical session and clear the member's policy override.
      OPENRIG_PERMISSION_POLICY: input.node.permissionPolicy ?? undefined,
      OPENRIG_AGENT_LOGICAL_ID: input.node.logicalId ?? undefined,
      ...input.stagingEnv,
    });
    // #3253: the staging launch's own warning (a limit it went ahead without) reaches the switch's result, also when
    // the successor then fails, a later step throwing included.
    let limitsNotice: { processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice } = {};
    let finishFork: ((committed?: NodeBinding) => void) | undefined;
    try {
      const removeEnv = claudeSideloadRemovedEnv(input.node.runtime ?? null, input.node.claudeSideload);
      const created = await this.tmuxAdapter.createSession(input.stagingSession, input.node.cwd ?? undefined, env,
        { processLimitsMode: "recovery", ...(removeEnv.length ? { removeEnv } : {}) });
      if (!created.ok) return { ok: false, code: created.code ?? "successor_create_failed", message: created.message ?? "The staging session couldn't be created." };
      if (created.processLimits) limitsNotice = { processLimits: created.processLimits };
      const panes = await this.tmuxAdapter.listPanes(input.stagingSession);
      if (panes.length !== 1) return { ok: false, code: "pane_unresolved", message: "The staging session should have exactly one new pane.", ...limitsNotice };
      const pane = panes[0]!.id;
      input.onPaneCreated(pane);
      await this.tmuxOptionDefaults?.applyToFreshSession(input.stagingSession);
      const shell = (await this.tmuxAdapter.getDefaultShell()) ?? "/bin/sh";
      // psmux reports the stem ("powershell") even when default-shell is an
      // absolute .exe path. Match only the shell selected for this fresh pane.
      const blank = await this.verifyPaneIsBlankShell(pane, this.tmuxAdapter.isNativeWindows
        ? shell.replace(/\.exe$/i, "") : shell, true);
      if (!blank.ok) {
        return { ok: false, code: "successor_pane_not_blank", message: `The staging pane is running ${blank.observed ?? "an unknown command"}, not a blank shell; the target runtime wasn't started.`, ...limitsNotice };
      }
      const adapter = this.adapterFor(input.node.runtime);
      const binding = successorBinding(input.node, input.stagingSession, pane, input.node.cwd ?? undefined,
        input.occupantGeneration, input.staged.binding);
      if (input.forkSource && adapter) {
        binding.stagedClaudeFork = true;
        finishFork = (committed) => adapter.finishStagedClaudeFork?.(binding, committed);
      }
      const started = await this.startAgent(input.node, input.stagingSession, pane, input.node.cwd ?? undefined,
        input.forkSource, input.occupantGeneration, { ...input.staged, canonicalSession: input.canonicalSession }, binding, adapter);
      const notes = [...(started.notes ?? []), ...(created.warnings ?? [])];
      if (!started.ok) {
        finishFork?.();
        return { ...started, ...(notes.length ? { notes } : {}), ...limitsNotice };
      }
      return { ...started, tmuxPane: pane, ...(notes.length ? { notes } : {}), ...limitsNotice,
        ...(input.forkSource && adapter ? { recheckReady: () => adapter.checkReady(binding), finishFork } : {}) };
    } catch (err) {
      finishFork?.();
      return { ok: false, code: "successor_launch_failed", message: (err as Error).message, ...limitsNotice };
    }
  }

  /** Retire only the pane this staging operation owns. The canonical seat is never the cleanup target. */
  async retireStagedClaudePane(session: string, pane: string): Promise<
    { ok: true; process: { state: "ended-graceful" | "ended-forced"; detail: string } }
    | { ok: false; message: string; process: { state: "not-touched" | "unknown" | "ended-graceful" | "ended-forced"; detail?: string } }
  > {
    let process: { state: "not-touched" | "unknown" | "ended-graceful" | "ended-forced"; detail?: string } = { state: "not-touched" };
    const checkStaging = async () => {
      const panes = await this.tmuxAdapter.listPanes(session, true);
      if (!panes.some(candidate => candidate.id === pane)) return "The staging pane changed before cleanup.";
      const others = panes.filter(candidate => candidate.id !== pane);
      if (!others.length) return null;
      const windows = await this.tmuxAdapter.listWindows(session);
      const listed = windows.map(window => `${window.index} (${window.name})`).join(", ");
      return `The staging session also holds panes ${others.map(candidate => candidate.id).join(", ")} in its windows${listed ? ` ${listed}` : ""}. The session was left in place.`;
    };
    try {
      const existing = await checkStaging();
      if (existing) return { ok: false, message: existing, process };
      const terminal = await this.tmuxAdapter.paneTerminal?.(pane);
      if (terminal && terminal.sessionName !== session) return { ok: false, message: "The staging pane moved before cleanup.", process };
      process = { state: "unknown" };
      const terminated = await this.terminateRetiree(pane, session, "claude-code", terminal);
      const exit = terminated.ok ? terminated : terminated.processExit;
      const ended = exit && { state: exit.path === "forced" ? "ended-forced" : "ended-graceful", detail: exit.detail } as const;
      if (ended) process = ended;
      if (!terminated.ok || !ended) return { ok: false, message: terminated.ok ? "The process outcome is unknown." : terminated.message, process };
      const ensureSolePane = async () => {
        const problem = await checkStaging();
        if (problem) throw new Error(problem);
      };
      // With the guard, recheck after its own identity reads and before each destructive effect.
      // A local unguarded adapter still checks all windows immediately before the call.
      if (!this.tmuxAdapter.deliveryGuard) await ensureSolePane();
      const removed = await this.tmuxAdapter.killSession(session, this.tmuxAdapter.deliveryGuard ? ensureSolePane : undefined,
        { onlyPane: pane, staging: true });
      if (!removed.ok) {
        const changed = removed.code === "guard_target_changed" ? await checkStaging() : null;
        return { ok: false, message: changed ?? removed.message ?? "The staging session could not be removed.", process };
      }
      this.tmuxAdapter.finishLaunchBinding(session);
      return { ok: true, process: ended };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error), process };
    }
  }

  /**
   * B1 — launch the successor into a live, ready agent via the runtime adapter's
   * `launchHarness` + readiness probe (the same primitives StartupOrchestrator
   * drives), capturing the launch resume token. No session/binding is
   * registered — the successor stays unmanaged until commit. The token is NEVER
   * logged or placed in a returned message.
   */
  private async startAgent(
    node: SuccessorNode,
    tmuxSession: string,
    tmuxPane: string,
    cwd: string | undefined,
    forkSource?: ForkSource,
    launchGeneration?: string | null,
    staged?: StagedLaunch,
    preparedBinding?: NodeBinding,
    /** The adapter a handover already resolved and preflighted; a staged switch resolves its target here. */
    resolvedAdapter?: RuntimeAdapter,
    firstInputText?: string,
  ): Promise<{ ok: true; firstInput?: FirstInputPassed; activityGrantId?: string; resumeToken?: string; resumeType?: string; resumeProvenance?: "launcher" | "passed"; launchResultFile?: string; appliedLaunch?: AppliedLaunchObservation; notes?: string[]; launchedExecutable?: { path: string; isScript: boolean } }
    | { ok: false; firstInput?: FirstInputPassed; code: string; message: string; notes?: string[]; launched?: true; resumeToken?: string; resumeType?: string; appliedLaunch?: AppliedLaunchObservation; launchedExecutable?: { path: string; isScript: boolean } }> {
    const adapter = resolvedAdapter ?? this.adapterFor(node.runtime);
    if (!adapter) return { ok: false, code: "successor_runtime_unsupported", message: noAdapter(node.runtime) };

    // Transient binding for the adapter launch/readiness probe — the successor
    // is unmanaged, so there is no persisted binding row (id/updatedAt are inert
    // for the adapter; it reads tmuxSession/tmuxPane/cwd/model). 0.5.2-07 (model
    // fidelity): the SPEC-pinned model IS carried now — a successor is a continuity
    // edge of the same seat, so its launch must read the seat's spec, else the
    // running topology silently drifts from the founder-designed one at every
    // handover. (config profile is still a tracked follow-on.)
    const binding = preparedBinding ?? successorBinding(node, tmuxSession, tmuxPane, cwd, launchGeneration, staged?.binding);

    // Slice 16: a staged runtime-switch successor gets its target materials before its harness starts.
    let notes: string[] | undefined;
    if (staged) {
      try { notes = await staged.prepare(binding, adapter); }
      catch (err) {
        return { ok: false, code: "successor_materials_failed", message: `The target runtime's materials couldn't be prepared: ${err instanceof Error ? err.message : String(err)}` };
      }
    }

    let launch: Awaited<ReturnType<RuntimeAdapter["launchHarness"]>>;
    try {
      const passesFirstInput = !forkSource && adapter instanceof CommunityHarnessRuntimeAdapter && adapter.firstInput();
      // #4719: a staged switch's handover goes in at launch, not typed into a harness that may still be starting.
      const launchInput = !passesFirstInput ? undefined : staged ? staged.firstInputText?.(notes ?? []) : firstInputText;
      launch = await adapter.launchHarness(binding, {
        name: staged?.canonicalSession ?? tmuxSession,
        ...(!staged || forkSource ? { inPlace: true } : {}),
        ...(forkSource ? { forkSource } : {}),
        ...(launchInput !== undefined ? { firstInputText: launchInput } : {}),
      });
    } catch (err) {
      return { ok: false, code: "successor_launch_failed", message: `Successor harness launch threw: ${err instanceof Error ? err.message : String(err)}` };
    }
    notes = [...(notes ?? []), ...(launch.warnings ?? [])];
    const notesNotice = notes.length ? { notes } : {};
    const passedInput = launch.firstInput ? { firstInput: launch.firstInput } : {};
    if (!launch.ok) {
      return { ok: false, ...passedInput, ...notesNotice, code: "successor_launch_failed", message: `Successor harness launch failed: ${launch.error}` };
    }

    // Capture the launch-scraped resume token (never logged). Persisted by the
    // composer at commit with provenance "scrape" (B2, launched modes).
    let resumeToken: string | undefined;
    let resumeType: string | undefined;
    let resumeProvenance: "launcher" | "passed" | undefined;
    const trimmed = launch.resumeToken?.trim();
    if (trimmed) {
      resumeToken = trimmed;
      resumeType = launch.resumeType;
      resumeProvenance = launch.resumeProvenance;
    }
    const launchedExecutable = launch.launchedExecutable ? { launchedExecutable: launch.launchedExecutable } : {};
    const appliedLaunch = launch.appliedLaunch ? { appliedLaunch: launch.appliedLaunch } : {};

    // OPR.0.4.3.04 rev2 code-review fix — checkReady/waitForReady can THROW after
    // createSession already succeeded (adapter/socket/permission errors rethrow).
    // A thrown exception must NOT reject createSuccessor before its kill/unwind
    // runs (that would LEAK the unmanaged successor + surface an unstructured 500).
    // Catch it here and return a STRUCTURED ok:false so the caller fails loudly at
    // step=start_agent, exactly like a returned readiness failure. Nothing kills the
    // pane (unwind invariant above): the launched successor may still be running there.
    const revokeRun = () => {
      if (launch.activityGrantId) new ActivityGrantStore(this.discoveryRepo.db).revoke({ grantId: launch.activityGrantId }, "successor_readiness_failed");
    };
    let readiness: ReadinessResult;
    try {
      readiness = await this.waitForReady(adapter, binding);
    } catch (err) {
      revokeRun();
      return {
        ok: false,
        code: "successor_readiness_failed",
        ...notesNotice,
        ...passedInput,
        message: `Successor readiness probe threw: ${err instanceof Error ? err.message : String(err)}`,
        launched: true,
        ...(resumeToken ? { resumeToken, resumeType } : {}),
        ...appliedLaunch,
        ...launchedExecutable,
      };
    }
    if (!readiness.ready) {
      revokeRun();
      const attention = isAttentionRequiredReadinessCode(readiness.code);
      // #4347: a launch whose script is still present (its run unconfirmed) says so, with the pane's last lines; an
      // attention code means the agent ran.
      const staged = attention ? undefined : await describeUnrunLaunch(this.tmuxAdapter, binding.tmuxSession, binding.tmuxPane);
      // #5222: the successor's pane is a login shell, which runs its profile before the launch line is typed. A profile that
      // reads the terminal has the same foreground as the shell's own prompt, so the check before typing can't tell them
      // apart; an inline launch that didn't become ready names that possibility. (A staged launch's diagnosis already does.)
      const screen = attention || staged ? undefined : await describeFailedLaunchScreen(this.tmuxAdapter, binding.tmuxSession, binding.tmuxPane);
      const unrun = staged ?? (screen && !this.tmuxAdapter.isNativeWindows ? `${LOGIN_PROFILE_MAY_TAKE_LAUNCH} ${screen}` : screen);
      return {
        ok: false,
        ...passedInput,
        ...notesNotice,
        code: attention ? "successor_attention_required" : "successor_not_ready",
        message: withUnrunLaunch(`Successor did not become a ready agent: ${readiness.reason ?? "readiness timeout"}`, unrun),
        launched: true,
        ...(resumeToken ? { resumeToken, resumeType } : {}),
        ...appliedLaunch,
        ...launchedExecutable,
      };
    }

    return { ok: true, ...passedInput, resumeToken, resumeType, ...(resumeProvenance ? { resumeProvenance } : {}), ...(launch.launchResultFile ? { launchResultFile: launch.launchResultFile } : {}), ...(launch.activityGrantId ? { activityGrantId: launch.activityGrantId } : {}), appliedLaunch: launch.appliedLaunch, ...launchedExecutable, ...notesNotice };
  }

  /** Use the installed community declaration; built-ins keep typed handover delivery. */
  usesFirstInput(runtime: string | null): boolean {
    const adapter = this.adapterFor(runtime);
    return adapter instanceof CommunityHarnessRuntimeAdapter && adapter.firstInput();
  }

  /** A built-in runtime's adapter from the map; a community harness's from its installed preset. A handover of a seat with
   *  no recorded harness selection launches its installed preset as before; what it launched is recorded at commit. */
  private adapterFor(runtime: string | null): RuntimeAdapter | undefined {
    return runtime ? (this.runtimeAdapters[runtime] ?? communityHarnessAdapter(this.runtimeAdapters, runtime)) : undefined;
  }

  /**
   * Wait for harness readiness with exponential backoff (1s→2s→…→16s cap,
   * configured timeout (30s by default) — mirrors StartupOrchestrator.waitForReady.
   */
  private async waitForReady(adapter: RuntimeAdapter, binding: NodeBinding): Promise<ReadinessResult> {
    const timeoutMs = resolveReadinessTimeoutMs(this.readinessTimeoutMs, this.readinessSettings);
    const startTime = Date.now();
    let delay = 1000;
    const maxDelay = 16_000;

    while (true) {
      const result = await adapter.checkReady(binding);
      if (result.ready) return result;
      if (isAttentionRequiredReadinessCode(result.code)) return result;

      const remaining = timeoutMs - (Date.now() - startTime);
      if (remaining <= 0) {
        return { ready: false, reason: `readiness timeout after ${timeoutMs / 1000}s: ${result.reason ?? "harness did not become interactive"}` };
      }

      await this.sleep(Math.min(delay, remaining));
      delay = Math.min(delay * 2, maxDelay);
    }
  }

  /**
   * Cutover: terminate the retiree occupant in its pane so the successor can respawn into it while
   * preserving scrollback (the shared in-place cutover, pane-cutover.ts). Returns which path terminated
   * the retiree, or a failure if it never became dead (then commit never runs).
   * #3901: the graceful step is the runtime's own exit, measured natively (runtime-exit.ts): TERM to Claude Code itself
   * (not to the pane's shell, which ignores it), `/exit` typed into an idle Codex with an empty input box. Another runtime,
   * or an agent that can't be identified, keeps the pane-level TERM then KILL. The signals and typed input are held to
   * `terminal`, the pane's terminal as it was resolved.
   */
  private async terminateRetiree(paneId: string, inputTarget: string, runtime: string | null, terminal: PaneTerminal | null | undefined): Promise<PaneTerminationResult> {
    return terminatePaneInPlace(this.tmuxAdapter, paneId, { pollMs: this.exitPollMs, timeoutMs: this.exitTimeoutMs, sleep: this.sleep }, "Retiree", inputTarget,
      { runtime, ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}), ...(terminal !== undefined ? { terminal } : {}) });
  }

  /** KI-14: is the respawned pane's foreground a bare shell? A non-shell here means the pane booted
   *  a baked-in command (the resumed-old-context defect) or the respawn was ignored. Classification
   *  is the shared shell-classifier PLUS the basename of the shell this launcher itself selected
   *  (r2-B1: a configured tcsh/csh — or any configured default shell — is a valid blank; a
   *  hard-coded set here false-refused AFTER the destructive cutover). One bounded retry absorbs
   *  shell spawn latency; a null probe counts as unverified (refuse, never assume). */
  /** `startupBudgetMs`: while a login shell's profile still holds the foreground (#5222), more reads until that much time has passed since
   *  the check began, reads and waits both counted. When the budget expires the check stops waiting for a pending read; the
   *  read itself is not cancelled, and an answer arriving after the budget is not accepted. */
  private async verifyPaneIsBlankShell(paneId: string, expectedShell: string, fresh: boolean, startupBudgetMs = 0): Promise<{ ok: true } | { ok: false; observed: string | null }> {
    const deadline = Date.now() + startupBudgetMs;
    // On native Windows OpenRig's loader is Windows PowerShell, so that name may be the loader before its shell starts.
    // Only a fresh pane's processes can show its shell idle: a respawn runs it under `<shell> -Command <shell>`.
    const processRead = fresh && this.tmuxAdapter.isNativeWindows;
    const named = (name: string | null) => !!name && isShellForeground(name, expectedShell)
      && !(processRead && name.toLowerCase() === "powershell");
    let observed: string | null = null;
    if (startupBudgetMs <= 0) {
      // The plain check: two reads, one poll apart.
      observed = await this.tmuxAdapter.getPaneCommand(paneId);
      if (named(observed)) return { ok: true };
      await this.sleep(this.exitPollMs);
      observed = await this.tmuxAdapter.getPaneCommand(paneId);
      if (named(observed)) return { ok: true };
    } else {
      // With a budget, every read and every wait is bounded by the time left. When it expires the check stops waiting for a
      // pending read (the read itself is not cancelled), and an answer arriving after the budget is not accepted: the last
      // answer within it stands.
      for (let first = true; ; first = false) {
        let left = deadline - Date.now();
        if (left <= 0) break;
        if (!first) {
          await this.sleep(Math.min(this.exitPollMs, left));
          left = deadline - Date.now();
          if (left <= 0) break;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        const read = await Promise.race([this.tmuxAdapter.getPaneCommand(paneId),
          new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), left); })]).finally(() => clearTimeout(timer));
        if (read === undefined || Date.now() > deadline) break;
        observed = read;
        if (named(observed)) return { ok: true };
      }
    }
    if (processRead) return this.verifyWindowsPaneIsBlankShell(paneId, observed);
    return { ok: false, observed };
  }

  /** psmux names a pane's command without ".exe" ("pwsh"), and a pane started with a private environment first shows
   *  its PowerShell loader, so the name doesn't match a default-shell given as a path. When the name didn't pass, the
   *  pane's processes are read instead, with the idle-shell check a stop uses, while the loader starts the shell. */
  private async verifyWindowsPaneIsBlankShell(paneId: string, observed: string | null): Promise<{ ok: true } | { ok: false; observed: string | null }> {
    const lineage = { target: paneId, tmux: this.tmuxAdapter, ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}),
      ...(this.consoleProcesses ? { consoleProcesses: this.consoleProcesses } : {}) };
    const deadline = Date.now() + WINDOWS_BLANK_SHELL_WAIT_MS;
    for (let attempt = 1; ; attempt++) {
      if (await verifyPaneEmptyShell(lineage)) return { ok: true };
      if (attempt >= WINDOWS_BLANK_SHELL_ATTEMPTS) break;
      await this.sleep(WINDOWS_BLANK_SHELL_POLL_MS);
      if (Date.now() >= deadline) break;
    }
    return { ok: false, observed };
  }

  /**
   * Composer unwind for a successor that launched but failed downstream (context delivery or continuity
   * verify). CUTOVER INVARIANT: the successor occupies the retiree's PRESERVED pane, so cleanup NEVER
   * kills the session — that would destroy the seat's recoverable state. It only marks the discovery
   * candidate vanished; the re-wakeable shell stays in the pane and the seat is recoverable from its
   * provider session file. (`tmuxSession` is retained for signature stability + call-site logging.)
   */
  async cleanup(_tmuxSession: string, discoveredId: string | null, activityGrantId?: string): Promise<void> {
    if (activityGrantId) new ActivityGrantStore(this.discoveryRepo.db).revoke({ grantId: activityGrantId }, "cutover_abandoned");
    if (discoveredId) this.discoveryRepo.markVanished([discoveredId]);
  }
}

function successorBinding(node: SuccessorNode, tmuxSession: string, tmuxPane: string, cwd: string | undefined,
  launchGeneration?: string | null, bindingOverrides?: StagedLaunch["binding"]): NodeBinding {
  return {
      id: "",
      nodeId: node.id,
      attachmentType: "tmux",
      tmuxSession,
      tmuxWindow: null,
      tmuxPane,
      cmuxWorkspace: null,
      cmuxSurface: null,
      updatedAt: "",
      cwd: cwd ?? "",
      launchGeneration: launchGeneration ?? undefined,
      claudeSideload: node.claudeSideload,
      nonInterruptive: node.nonInterruptive,
      kernelAuthority: node.kernelAuthority,
      teamPermissionDefault: node.teamPermissionDefault,
      automaticPermissionFallback: node.automaticPermissionFallback,
      claudePermissions: node.claudePermissions,
      claudeAutoMode: node.claudeAutoMode,
      claudeDeniedMcpServers: node.claudeDeniedMcpServers,
      claudeMcp: node.runtime === "claude-code" ? node.claudeMcp : undefined,
      codexPermissions: node.codexPermissions,
      // Seam B: continuity — the successor launches at the departing seat's posture.
      ...(node.launchPosture ? { launchPosture: node.launchPosture } : {}),
      ...(node.permissionMode ? { permissionMode: node.permissionMode } : {}),
      ...(node.claudeNativeDefault && node.runtime === "claude-code" ? { claudeNativeDefault: true } : {}),
      // 0.5.2-07: the successor reads the seat's SPEC-pinned model (adapter emits -m/--model).
      model: node.model ?? undefined,
      // #75: the successor reads the seat's resolved effort (saved choice, else authored).
      effort: node.effort ?? undefined,
      advisor: node.advisor ?? undefined,
      // 0.5.2-07 A4-profile: the successor reads the seat's SPEC-pinned codex config profile (adapter emits -p).
      codexConfigProfile: node.codexConfigProfile ?? undefined,
      codexRebuildPermissions: node.codexRebuildPermissions,
      ...(node.codexGuidance ? { codexGuidance: node.codexGuidance } : {}),
      ...(node.launchAdditions ? { launchAdditions: node.launchAdditions } : {}),
      ...(node.launchWrapper?.length ? { launchWrapper: node.launchWrapper } : {}),
      ...(bindingOverrides ?? {}),
  };
}

function noAdapter(runtime: string | null): string {
  return `No runtime adapter for "${runtime ?? "unknown"}"; a live successor cannot be launched for this seat.`;
}

function compactEnv(input: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string" && value.length > 0) result[key] = value;
  }
  return result;
}
