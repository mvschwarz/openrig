import { isAbsolute } from "node:path";
import { finishPendingSeatRenamePaths } from "./seat-rename-paths.js";
import type { SeatRenameConfigMove } from "./seat-rename-config.js";
import { listNamedSessionPanes } from "../adapters/session-pane-lookup.js";
import type Database from "better-sqlite3";
import type { RigRepository } from "./rig-repository.js";
import { SessionAddressConflict, type SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import type { TranscriptStore } from "./transcript-store.js";
import type { PersistedEvent } from "./types.js";
import { validateSessionName, deriveSessionName, boundSessionNameProblem } from "./session-name.js";
import {
  startTranscriptRotation,
  getTranscriptRotationOptionsFromEnv,
} from "./transcript-rotation.js";
import type { TmuxOptionDefaultsApplier } from "./tmux-option-defaults.js";
import { observeSolePane, paneObservationVerdict } from "./pane-binding-observation.js";
import { SeatIdentityStore } from "./seat-identity-store.js";
import type { OccupantKind } from "./session-registry.js";
import { mergeSeatEnv, seatEnvLaunchVars, type SeatEnv } from "./seat-env.js";
import { withoutRuntimeHomes } from "./seat-runtime-home.js";
import { SEAT_NODE_ENV, SEAT_PROJECT_DIR_ENV, claudeSideloadEnabled, claudeSideloadRemovedEnv, seatCodexCorePluginDir, seatCorePluginDir, seatPluginEnv } from "./claude-core-plugin-env.js";
import { durableNodeExecutable } from "./durable-node-executable.js";
import { launchDirEnv, recordSeatFolderEnvInSession, seatFolderEnvWarning } from "./seat-launch-environment.js";
import { retireSeatCoreSkillCopiesForNode, seatSkillPluginDirForNode } from "./seat-skill-storage.js";
import { seatLaunchAdditionsForLaunch } from "./seat-launch-additions.js";
import { terminatePaneInPlace, type PaneCutoverTiming } from "./pane-cutover.js";
import { verifyPaneEmptyShell, type NativeProcessLister } from "./native-process-lineage.js";
import { tmuxSessionHome } from "./tmux-session-home.js";
import { tmuxAttachCommand, tmuxKillSessionCommand } from "../adapters/tmux-server.js";

import type { Session, Binding } from "./types.js";
import type { HostHold } from "./host-hold.js";

export type LaunchResult =
  | { ok: true; sessionName: string; session: Session; binding: Binding; warnings?: string[];
    /** #3245: `launch.claude_sideload` as this launch applied it, for the rest of the launch to apply the same. */
    claudeSideload: boolean;
    /** #3253: a takeover that went ahead without the seat's requested process limit (the request stays stored). */
    processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice }
  | { ok: false; code: string; message: string;
    /** #3253: a refused launch's limit problem (`process_limits_*`), and whether a retry may succeed. */
    retryable?: boolean; processLimits?: import("../adapters/tmux.js").SeatProcessLimitsProblem;
    /** #3870: a kept-pane takeover's failed session update, when the launch then fails (its shell, a race, or registration). */
    warnings?: string[] };

interface LaunchOpts {
  /** Startup selected-history only: refuse a same-name replacement. */
  expectedNodeId?: string;
  beforeEffect?: () => boolean;
  /** Selected startup only: the seat must still have no claimant before its new row is registered. */
  beforeRegistration?: () => boolean;
  sessionName?: string;
  cwd?: string;
  /**
   * Per-seat silence window override (seconds). Currently inert: the
   * live SeatActivityService poller uses the global default (3s) and
   * does not read per-seat windows. Retained for future per-seat-poller
   * decision. Caller plumbs from AgentSpec.profile.activity.
   */
  silenceWindowSeconds?: number;
  /** A deliberate fresh occupant is distinct from initial rig boot in the tenure ledger. */
  occupantKind?: OccupantKind;
  /** Told the new session's id as soon as its row is committed, before the launch goes on. */
  onSessionRegistered?: (sessionId: string) => void;
  /** One-off env for this launch only (`rig up --env`); wins over the spec's env and is not saved. */
  env?: SeatEnv;
  /** The seat's resolved plugin locations (what the profile resolver selected for it, or a snapshot saved). A Claude
   *  seat whose selection includes the vendored openrig-core plugin loads it. Without this the node's saved startup
   *  context is read. */
  pluginPaths?: readonly string[];
  /** Launch into this pane of the seat's existing session (named by `sessionName`) instead of a new session: its process
   *  is ended in place and a shell started there, so the pane and its scrollback stay. */
  keepPane?: string;
  /** #888, with `keepPane`: read the pane again just before its process is ended, and take it over only while it holds
   *  nothing but its idle shell (verifyPaneEmptyShell). A pane now running something, or one that can't be read, is left
   *  alone (`pane_not_empty`). */
  emptyShellRecheck?: boolean;
  standby?: import("./seat-standby.js").StandbyStop;
  /** `sessionName` is the name this seat was bound to (restore keeps it). It is launched under that name even outside
   *  OpenRig's naming pattern, as an adopted seat's own tmux session name is, when boundSessionNameProblem finds none. */
  keepsBoundSessionName?: boolean;
  /** #3253: how the new session treats the seat's process limit it can't apply (default "fresh": refused). A restore or
   *  resume passes "recovery": it goes ahead without the limit, with a structured warning. */
  processLimitsMode?: import("../adapters/tmux.js").ProcessLimitsMode;
  /** The caller asked the machine's hold (hostHoldRefusal) before anything it stopped or cleaned: a hold that turned on
   *  since then doesn't stop the replacement, which would leave the seat with nothing running. */
  hostHoldAsked?: boolean;
  /** A launch from a spec: create the member's declared working folder when it isn't there yet, before the terminal
   *  starts in it. A restore or relaunch leaves this unset, so a saved folder missing on this machine isn't recreated. */
  createCwd?: boolean;
  /** #3245: `launch.claude_sideload` as the calling operation read it; without it the launch reads it. */
  claudeSideload?: boolean;
}

interface NodeLauncherDeps {
  onSeatRenameBeforeMove?: (from: string) => void;
  onSeatRenameComplete?: (from: string, to: string) => void;
  onSeatRenameConfigMove?: (move: SeatRenameConfigMove, from: string, to: string) => void;
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  tmuxAdapter: TmuxAdapter;
  transcriptStore?: TranscriptStore;
  sessionEnv?: Record<string, string | undefined>;
  /** Extra launch env for one runtime only (OMP's provider keys), merged over
   *  sessionEnv so other runtimes' seats never receive it. */
  runtimeSessionEnv?: Record<string, Record<string, string | undefined>>;
  /** Where the daemon vendors its plugins; default is `plugins` under the OpenRig home (tests). */
  pluginsDir?: string;
  /** Default silence window (seconds). Currently used only as the
   *  SeatActivityService global default (3s). Per-seat override via
   *  LaunchOpts is currently inert. */
  defaultSilenceWindowSeconds?: number;
  /**
   * OPR.0.4.6.02 S1 — the SHARED tmux option-defaults applier (mouse/status
   * session-scope + set-clipboard/copy-command server-scope), applied to the
   * just-created session at launch. Injected from startup so the same
   * instance (and its once-per-daemon server-defaults memo) is shared with
   * SuccessorSessionLauncher. When omitted (most unit tests), the launch path
   * skips option application entirely.
   */
  tmuxOptionDefaults?: TmuxOptionDefaultsApplier;
  /** How long a kept pane's process gets to exit, per signal (default: polled every 100 ms, 3 s each). */
  paneExit?: PaneCutoverTiming;
  /** The process listing the empty-shell recheck reads (#888); injectable for tests. */
  listProcesses?: NativeProcessLister;
  /** Creates a folder and its parents, for `createCwd`. When omitted (most unit tests), a launch creates no folder. */
  createFolder?: (path: string) => void;
  /** The machine's own hold while it is out of room (host-hold.ts): a new agent outside the kernel isn't started. */
  hostHold?: () => HostHold | null;
}

/** For a kept pane: the failures that come before its takeover sent any signal, so this attempt stopped nothing. Every
 *  later failure comes after TERM, and a death probe that fails reads as "not ended", so those stay unknown. */
export const NOTHING_STOPPED_LAUNCH_CODES: ReadonlySet<string> = new Set([
  "node_not_found", "selection_changed", "already_bound", "invalid_session_name", "address_conflict", "rename_committed_moves_pending",
  "pane_not_found",
  // #888: the empty-shell recheck refused before any signal.
  "pane_not_empty",
  // The machine's own hold refused before anything was touched.
  "host_hold",
]);

/** For a new terminal: the failures that leave none, the refusals before its creation and tmux reporting that none was
 *  created. An unconfirmed creation, a failed write and every later failure stay unknown. */
export const NO_TERMINAL_LAUNCH_CODES: ReadonlySet<string> = new Set([
  "node_not_found", "selection_changed", "already_bound", "invalid_session_name", "address_conflict", "rename_committed_moves_pending",
  "session_not_created",
  // #3253: refused by the scope check before tmux is asked for a session. `process_limits_unverified` is not here: it
  // can also come after the session was made, when its scope start isn't confirmed, and that session's removal is
  // best effort.
  "process_limits_unsupported", "process_limits_setup", "process_limits_invalid",
]);

export class NodeLauncher {
  readonly db: Database.Database;
  private rigRepo: RigRepository;
  private sessionRegistry: SessionRegistry;
  private eventBus: EventBus;
  private tmuxAdapter: TmuxAdapter;
  private transcriptStore: TranscriptStore | null;
  private sessionEnv: Record<string, string>;
  private runtimeSessionEnv: Record<string, Record<string, string | undefined>>;
  private pluginsDir: string | undefined;
  private defaultSilenceWindowSeconds: number;
  private tmuxOptionDefaults: TmuxOptionDefaultsApplier | null;
  private createFolder: ((path: string) => void) | null;
  private hostHold: (() => HostHold | null) | null;
  private paneExit: PaneCutoverTiming;
  private listProcesses?: NativeProcessLister;
  private onSeatRenameComplete?: (from: string, to: string) => void;
  private onSeatRenameConfigMove?: (move: SeatRenameConfigMove, from: string, to: string) => void;
  private onSeatRenameBeforeMove?: (from: string) => void;

  /** The machine's own hold, as a refusal for a new agent in this rig (host-hold.ts), or null. The kernel is never held.
   *  Callers that stop or clean anything before launching ask first, so a held machine keeps what it has. */
  hostHoldRefusal(rigName: string): { ok: false; code: "host_hold"; message: string; retryable: true } | null {
    if (rigName === "kernel") return null;
    const hold = this.hostHold?.() ?? null;
    return hold ? { ok: false, code: "host_hold", message: hold.message, retryable: true } : null;
  }

  constructor(deps: NodeLauncherDeps) {
    // Hard runtime invariant: all domain services must share the same db handle.
    // Without this, db.transaction() in launchNode cannot span all writes atomically.
    if (deps.db !== deps.rigRepo.db) {
      throw new Error("NodeLauncher: rigRepo must share the same db handle");
    }
    if (deps.db !== deps.sessionRegistry.db) {
      throw new Error("NodeLauncher: sessionRegistry must share the same db handle");
    }
    if (deps.db !== deps.eventBus.db) {
      throw new Error("NodeLauncher: eventBus must share the same db handle");
    }

    this.db = deps.db;
    this.rigRepo = deps.rigRepo;
    this.sessionRegistry = deps.sessionRegistry;
    this.eventBus = deps.eventBus;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.listProcesses = deps.listProcesses;
    this.onSeatRenameComplete = deps.onSeatRenameComplete;
    this.onSeatRenameConfigMove = deps.onSeatRenameConfigMove;
    this.onSeatRenameBeforeMove = deps.onSeatRenameBeforeMove;
    this.transcriptStore = deps.transcriptStore ?? null;
    this.sessionEnv = compactEnv(deps.sessionEnv ?? {});
    this.runtimeSessionEnv = deps.runtimeSessionEnv ?? {};
    this.pluginsDir = deps.pluginsDir;
    this.defaultSilenceWindowSeconds = deps.defaultSilenceWindowSeconds ?? 3;
    this.tmuxOptionDefaults = deps.tmuxOptionDefaults ?? null;
    this.createFolder = deps.createFolder ?? null;
    this.hostHold = deps.hostHold ?? null;
    this.paneExit = deps.paneExit ?? { pollMs: 100, timeoutMs: 3_000, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };
  }

  /** Called under the seat's lifecycle lease, before any restore/launch writer uses its new paths. */
  finishPendingSeatRename(nodeId: string): void {
    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(nodeId)) throw new Error("Seat rename recovery requires its lifecycle lease");
    finishPendingSeatRenamePaths(this.db, nodeId, undefined, this.onSeatRenameComplete, this.onSeatRenameBeforeMove, this.onSeatRenameConfigMove);
  }

  async launchNode(
    rigId: string,
    logicalId: string,
    opts?: LaunchOpts
  ): Promise<LaunchResult> {
    // 1. Validate node exists and is unbound
    const rig = this.rigRepo.getRig(rigId);
    if (!rig) {
      return { ok: false, code: "node_not_found", message: `Rig ${rigId} not found` };
    }

    const node = rig.nodes.find((n) => n.logicalId === logicalId);
    if (!node) {
      return { ok: false, code: "node_not_found", message: `Node ${logicalId} not found in rig` };
    }
    // A machine out of room starts no new agent. The kernel (the Advisor and the Operator) still starts, and a restore
    // or resume brings back an agent that was already there.
    const hold = opts?.processLimitsMode !== "recovery" && !opts?.hostHoldAsked ? this.hostHoldRefusal(rig.rig.name) : null;
    if (hold) return hold;
    const selectedRegistrationAllowed = () => !opts?.expectedNodeId || (
      !!this.rigRepo.getRig(rigId)?.nodes.some(current => current.id === node.id && current.logicalId === logicalId)
      && !!opts.beforeEffect?.() && !!opts.beforeRegistration?.()
    );
    if (opts?.expectedNodeId && (node.id !== opts.expectedNodeId || !opts.beforeEffect?.())) {
      return { ok: false, code: "selection_changed", message: "The selected node or history changed before launch." };
    }

    const guard = this.tmuxAdapter.deliveryGuard;
    if (guard && !guard.ownsLifecycle(node.id)) {
      return guard.lifecycle([node.id], () => this.launchNode(rigId, logicalId, opts));
    }
    try { this.finishPendingSeatRename(node.id); }
    catch (error) { return { ok: false, code: "seat_path_move_pending", message: `Seat path move is unfinished; nothing launched: ${String(error)}` }; }
    if (!selectedRegistrationAllowed()) {
      return { ok: false, code: "selection_changed", message: "The selected node or history changed before launch." };
    }

    // A kept pane keeps its binding through the takeover, so the delivery guard can still resolve it.
    const keptBinding = opts?.keepPane !== undefined && node.binding?.tmuxPane === opts.keepPane
      && node.binding?.tmuxSession === (opts.sessionName ?? deriveSessionName(rig.rig.name, logicalId));
    if (node.binding !== null && !keptBinding) {
      return { ok: false, code: "already_bound", message: `Node ${logicalId} is already bound` };
    }

    // 2. Derive or validate session name
    const sessionName = opts?.sessionName ?? deriveSessionName(rig.rig.name, logicalId);
    const keptBoundName = opts?.keepsBoundSessionName === true && opts.sessionName !== undefined && boundSessionNameProblem(sessionName) === null;
    if (!validateSessionName(sessionName) && !keptBoundName) {
      return {
        ok: false,
        code: "invalid_session_name",
        message: `Derived session name "${sessionName}" does not match OpenRig naming pattern`,
      };
    }

    try { this.sessionRegistry.assertAddressAvailable(node.id, sessionName); }
    catch (error) {
      if (!(error instanceof SessionAddressConflict)) throw error;
      return { ok: false, code: error.code, message: error.message };
    }

    // 3. Reserve the source-bound occupant generation before the process starts. Reservation is
    // side-effect-free and fail-open: an unavailable ledger yields null and the launch remains valid.
    if (!selectedRegistrationAllowed()) {
      return { ok: false, code: "selection_changed", message: "The selected node or history changed before launch." };
    }
    const occupantGeneration = this.sessionRegistry.reserveOccupantGeneration();

    // Create tmux session with OpenRig identity env vars. A duplicate is a
    // collision, never authority to kill an unmanaged same-name session.
    const specEnv = this.rigRepo.getEffectiveSeatEnv(node.id);
    const sideload = opts?.claudeSideload ?? claudeSideloadEnabled();
    const corePluginDir = seatCorePluginDir(node, this.db, sideload, opts?.pluginPaths, this.pluginsDir);
    // #2426: a seat that loads the vendored plugin itself drops OpenRig's earlier copies of its skills before it starts.
    // A kept pane's running occupant is stopped only inside takeOverPane, so there the copies wait until it has ended.
    const retireCoreCopies = () => corePluginDir ? retireSeatCoreSkillCopiesForNode(this.db, node.id, corePluginDir) : [];
    const coreCopyNotes: string[] = opts?.keepPane ? [] : retireCoreCopies();
    // OPR.0.7.0.13 — the seat's own skills, from storage keyed by its rig and logical seat (every launch path).
    const seatSkillDir = seatSkillPluginDirForNode(this.db, node.id);
    // OPR.0.7.0.9: the seat's own plugin folders (copies in its seat storage), after its generated plugin.
    const additionPluginDirs = seatLaunchAdditionsForLaunch(this.db, node.id, sideload).additions?.pluginDirs ?? [];
    const codexCorePluginDir = seatCodexCorePluginDir(node, this.db, opts?.pluginPaths, this.pluginsDir);
    const sessionCwd = opts?.cwd ?? node.cwd ?? undefined;
    // A spec's member starts in the folder it declares: one that isn't there yet is created before the terminal starts,
    // as the kernel creates its own. A failure is named and the launch goes on, in tmux's fallback folder.
    const cwdNotes: string[] = [];
    if (opts?.createCwd && sessionCwd && isAbsolute(sessionCwd) && this.createFolder) {
      try { this.createFolder(sessionCwd); }
      catch (err) { cwdNotes.push(`${logicalId}'s working directory ${sessionCwd} couldn't be created: ${(err as Error).message}`); }
    }
    const launchEnv = (oneOff?: SeatEnv) => compactEnv({
      OPENRIG_NODE_ID: node.id,
      OPENRIG_SESSION_NAME: sessionName,
      OPENRIG_RUNTIME: node.runtime ?? undefined,
      // A dynamically rig-add/grow'd member never gets written back into rig.yaml (OPR.0.3.3.24
      // dropped that round-trip), so a launcher reading the DB record is the only reliable source.
      OPENRIG_AGENT_LOGICAL_ID: logicalId,
      OPENRIG_PERMISSION_POLICY: node.permissionPolicy ?? undefined,
      ...this.sessionEnv,
      ...(node.runtime ? this.runtimeSessionEnv[node.runtime] : undefined),
      // A one-off CLAUDE_CONFIG_DIR or CODEX_HOME is left out: a seat's home comes from its stored env: alone.
      ...seatEnvLaunchVars(seatPluginEnv(mergeSeatEnv(specEnv, oneOff && withoutRuntimeHomes(oneOff)), [corePluginDir, seatSkillDir, ...additionPluginDirs], node.runtime, sideload)),
      // The launch project of a seat that loads the plugin, so a Claude started elsewhere inside the seat is not taken for it.
      // For a Codex seat it is also the selection signal its plugin hooks check, beside the interpreter they run with.
      [SEAT_PROJECT_DIR_ENV]: corePluginDir || codexCorePluginDir ? sessionCwd : undefined,
      [SEAT_NODE_ENV]: corePluginDir || codexCorePluginDir ? durableNodeExecutable() : undefined,
      // #3328: every seat, whatever its plugins: the folder this terminal starts in (the -c below).
      ...launchDirEnv(sessionCwd),
      OPENRIG_OCCUPANT_GENERATION: occupantGeneration ?? undefined,
    });
    const openRigEnv = launchEnv(opts?.env);
    if (!selectedRegistrationAllowed()) {
      return { ok: false, code: "selection_changed", message: "The selected node or history changed before launch.",
        ...failedLaunchWarnings({ warnings: [...coreCopyNotes, ...cwdNotes] }) };
    }
    // #3245: a Claude seat with launch.claude_sideload off mustn't get CLAUDE_CODE_PLUGIN_DIRS from tmux's environment.
    const removeEnv = claudeSideloadRemovedEnv(node.runtime, sideload);
    const removedEnv = removeEnv.length ? { removeEnv } : {};
    const tmuxResult = opts?.keepPane
      ? await this.takeOverPane(sessionName, opts.keepPane, sessionCwd, openRigEnv, node.id, node.runtime ?? null, opts.standby, opts.emptyShellRecheck, removeEnv)
      // #3253: the launch mode is passed only when there is one, so a launch without it calls createSession as before.
      : opts?.processLimitsMode
        ? await this.tmuxAdapter.createSession(sessionName, sessionCwd, openRigEnv, { processLimitsMode: opts.processLimitsMode, ...removedEnv })
        : removeEnv.length ? await this.tmuxAdapter.createSession(sessionName, sessionCwd, openRigEnv, removedEnv)
          : await this.tmuxAdapter.createSession(sessionName, sessionCwd, openRigEnv);
    // #4372: a failure after this point still reports the warnings collected before it.
    const terminalWarnings = failedLaunchWarnings(tmuxResult).warnings ?? [];
    if (!tmuxResult.ok) {
      const message = tmuxResult.code === "duplicate_session" && !opts?.keepPane
        ? await existingSessionMessage(this.tmuxAdapter, sessionName, this.sessionEnv.OPENRIG_HOME,
          !!this.db.prepare("SELECT 1 FROM sessions WHERE node_id = ? AND session_name = ? LIMIT 1").get(node.id, sessionName))
        : tmuxResult.message;
      return { ok: false, code: tmuxResult.code, message,
        ...(tmuxResult.retryable !== undefined ? { retryable: tmuxResult.retryable } : {}),
        ...(tmuxResult.processLimits ? { processLimits: tmuxResult.processLimits } : {}),
        ...failedLaunchWarnings({ warnings: [...coreCopyNotes, ...cwdNotes, ...terminalWarnings] }) };
    }
    // A replacement during the awaited terminal creation must never receive
    // this attempt's new session row. The pane's present owner cannot be
    // proved after this await, so leave it for reconciliation rather than
    // killing a same-name replacement.
    if (!selectedRegistrationAllowed()) {
      return { ok: false, code: "selection_changed_after_creation", message: "The selected node or history changed during terminal creation. The terminal outcome needs inspection.",
        ...failedLaunchWarnings({ warnings: [...coreCopyNotes, ...cwdNotes, ...terminalWarnings] }) };
    }
    // The kept pane's process has ended in place and a bare shell runs there; nothing has launched into it yet.
    if (opts?.keepPane) coreCopyNotes.push(...retireCoreCopies());

    // The session's own non-fatal warnings (#771: the parent-session identity cleanup).
    const launchWarnings: string[] = [...coreCopyNotes, ...cwdNotes, ...terminalWarnings];

    // A one-off `rig up --env` value is on the first pane's command line and, because that is how
    // `new-session -e` works, in the session environment, which a respawned pane (a handover
    // successor) inherits. The first pane has already started with it, so take it back out of the
    // session: the spec's or OpenRig's own value for a name they set, no value for the rest.
    // A name that can't be taken out leaves this seat running as launched; the warning says what a
    // later pane would inherit and how to put it back. It never carries a value or tmux's text.
    if (opts?.env && Object.keys(opts.env).length > 0) {
      for (const name of await this.dropOneOffFromSession(sessionName, Object.keys(opts.env), launchEnv())) {
        launchWarnings.push(`The one-off --env setting ${name} could not be taken out of session "${sessionName}"'s environment. `
          + `The seat runs as launched, but a pane that later respawns in this session, such as a handover successor, would start with it. `
          + `Before that, put it back with \`tmux set-environment -t ${sessionName} ${name} <usual value>\`, or remove it with \`tmux set-environment -t ${sessionName} -u ${name}\`.`);
      }
    }

    // Observe the pane before the DB transaction. A concrete pane is committed
    // with session+binding; an unresolved pane gets a durable named verdict in
    // that same transaction rather than carrying an unexplained NULL forward.
    const paneObservation = opts?.keepPane ? { ok: true as const, pane: opts.keepPane } : await observeSolePane(this.tmuxAdapter, sessionName);
    if (!selectedRegistrationAllowed()) {
      return { ok: false, code: "selection_changed_after_creation", message: "The selected node or history changed during pane observation. The terminal outcome needs inspection.", ...failedLaunchWarnings({ warnings: launchWarnings }) };
    }

    // 3a2. OPR.0.4.6.02 S1 — apply the daemon's tmux option defaults to the
    // JUST-CREATED session via the shared applier (mouse/status session-scope
    // + set-clipboard/copy-command server-scope). Touches only this new
    // session, never an existing one (BR-1 never-retro). Option-set failures
    // come back as non-fatal launch warnings.
    const serverOptionNotes: string[] = [];
    if (this.tmuxOptionDefaults && !opts?.keepPane) {
      const optionWarnings = await this.tmuxOptionDefaults.applyToFreshSessionByScope(sessionName);
      serverOptionNotes.push(...optionWarnings.server);
      launchWarnings.push(...optionWarnings.session, ...serverOptionNotes);
    }

    // 3b. Start transcript rotation (V1 pre-release CLI/daemon Item 1:
    // bounded capture-pane overwrite replaces the unbounded pipe-pane
    // mechanism). Failures inside individual rotation ticks are silent
    // (best-effort); only the transcript directory not being writable
    // surfaces a launch warning.
    const transcriptNotes: string[] = [];
    if (this.transcriptStore?.enabled) {
      const dirOk = this.transcriptStore.ensureTranscriptDir(rig.rig.name);
      if (dirOk) {
        const transcriptPath = this.transcriptStore.getTranscriptPath(rig.rig.name, sessionName);
        startTranscriptRotation(
          this.tmuxAdapter,
          sessionName,
          transcriptPath,
          getTranscriptRotationOptionsFromEnv(),
          getTranscriptRotationOptionsFromEnv,
        );
      } else {
        transcriptNotes.push(`Transcript directory creation failed for rig ${rig.rig.name}`);
        launchWarnings.push(...transcriptNotes);
      }
    }

    // 4. DB transaction: session + binding + event (atomic)
    if (!selectedRegistrationAllowed()) {
      return { ok: false, code: "selection_changed_after_creation", message: "The selected node or history changed before registration. The terminal outcome needs inspection.", ...failedLaunchWarnings({ warnings: launchWarnings }) };
    }
    let persistedEvent: PersistedEvent;
    let createdSessionId: string | null = null;
    try {
      const txn = this.db.transaction(() => {
        // This synchronous check and the writes share one transaction. A self-attach
        // that won an awaited boundary keeps its binding; it is never compensated.
        if (!selectedRegistrationAllowed()) return null;
        const session = this.sessionRegistry.registerSession(
          node.id,
          sessionName,
          opts?.occupantKind ?? "initial",
          occupantGeneration,
          { keptBoundName, ...(sessionCwd ? { launchedCwd: sessionCwd } : {}) },
        );
        createdSessionId = session.id;
        this.sessionRegistry.updateStatus(session.id, "running");
        this.sessionRegistry.updateBinding(node.id, {
          tmuxSession: sessionName,
          ...(paneObservation.ok ? { tmuxPane: paneObservation.pane } : {}),
        });
        if (!paneObservation.ok) {
          new SeatIdentityStore(this.db).upsert(paneObservationVerdict({
            nodeId: node.id,
            sessionId: session.id,
            sessionName,
            observation: paneObservation,
          }));
        }
        return this.eventBus.persistWithinTransaction({
          type: "node.launched",
          rigId,
          nodeId: node.id,
          logicalId: node.logicalId,
          sessionName,
        });
      });
      // #4665's class: the registration reads (the selection, the address) before it writes, so it reserves the writer first. A
      // write another connection commits in between would otherwise fail this one on a stale snapshot ("database is locked").
      const event = txn.immediate();
      if (!event) return { ok: false, code: "selection_changed_after_creation", message: "The selected node gained another occupant before registration. The terminal outcome needs inspection.", ...failedLaunchWarnings({ warnings: launchWarnings }) };
      persistedEvent = event;
    } catch (err) {
      // DB failed — best-effort tmux cleanup
      // Only a session this launch created is removed. A kept pane is the person's own, with its scrollback, so it's left
      // for recovery.
      const sessionRemoved = !opts?.keepPane && (await this.tmuxAdapter.killSession(sessionName)).ok;
      return {
        ok: false,
        code: "db_error",
        message: err instanceof Error ? err.message : String(err),
        // #3870: a kept pane stays, and a new session may survive failed cleanup. Only confirmed removal makes its
        // session-specific warnings irrelevant (#4372); the tmux server, and its server-option warnings, outlive it.
        ...failedLaunchWarnings({ warnings: sessionRemoved
          ? [...coreCopyNotes, ...cwdNotes, ...serverOptionNotes, ...transcriptNotes] : launchWarnings }),
      };
    }

    if (createdSessionId) opts?.onSessionRegistered?.(createdSessionId);
    this.tmuxAdapter.deliveryGuard?.rebindLifecycle(node.id);
    this.tmuxAdapter.finishLaunchBinding?.(sessionName);

    // 5. Notify subscribers (best-effort, after commit)
    this.eventBus.notifySubscribers(persistedEvent);

    // 6. Fetch the created session + binding for the caller
    const sessions = this.sessionRegistry.getSessionsForRig(rigId);
    const session = sessions.find((s) => s.id === createdSessionId);
    const binding = this.sessionRegistry.getBindingForNode(node.id);

    return {
      ok: true,
      sessionName,
      session: session!,
      binding: binding!,
      claudeSideload: sideload,
      warnings: launchWarnings.length > 0 ? launchWarnings : undefined,
      ...(tmuxResult.ok && "processLimits" in tmuxResult && tmuxResult.processLimits ? { processLimits: tmuxResult.processLimits } : {}),
    };
  }

  /** A kept pane's takeover, as a handover's cutover does it: its process ends in place (the pane survives it, with its
   *  scrollback; #3901: a Claude Code or Codex occupant exits through its own shutdown first), then a shell starts in it
   *  with this launch's environment, for the runtime to launch into. Nothing is touched when the pane isn't in the session. */
  private async takeOverPane(sessionName: string, pane: string, cwd: string | undefined, env: Record<string, string>, nodeId: string,
    runtime: string | null, standby?: import("./seat-standby.js").StandbyStop, emptyShellRecheck?: boolean, removeEnv: readonly string[] = []):
    Promise<{ ok: true; warnings?: string[]; processLimits?: import("../adapters/tmux.js").SeatProcessLimitsNotice }
      | { ok: false; code: string; message: string; retryable?: boolean; processLimits?: import("../adapters/tmux.js").SeatProcessLimitsProblem;
        warnings?: string[] }> {
    let panes: Array<{ id: string }> = [];
    try { panes = await listNamedSessionPanes(this.tmuxAdapter, sessionName); } catch { /* an unreadable session holds no pane to keep */ }
    // #3901: the pane's terminal (its session's immutable id and the tmux server), which the stop's effects are held to.
    const terminal = this.tmuxAdapter.paneTerminal ? await this.tmuxAdapter.paneTerminal(pane) : undefined;
    if (!panes.some((candidate) => candidate.id === pane) || (terminal && terminal.sessionName !== sessionName)) {
      return { ok: false, code: "pane_not_found", message: `Pane ${pane} isn't in tmux session "${sessionName}", so nothing was stopped.` };
    }
    // #3253: the seat's scope is checked before the running process is ended, so the respawn after the stop reuses that
    // check. The respawn runs in recovery mode: a limit never stops the takeover after the stop, and a warning that it
    // went on without the limit is logged only once it has.
    await this.tmuxAdapter.seatProcessLimitsRecoveryPlan?.(nodeId);
    // The guard resolves the selected seat before writing to its immutable pane id.
    const inputTarget = this.tmuxAdapter.deliveryGuard ? nodeId : pane;
    let shell: string | null = null;
    if (this.tmuxAdapter.isNativeWindows) {
      shell = await this.tmuxAdapter.getDefaultShell();
      if (!shell) return { ok: false, code: "default_shell_unavailable", message: "The Windows default shell could not be read, so nothing was stopped. Check the psmux default-shell option and retry." };
    }
    if (standby) {
      if (standby.nodeId !== nodeId || standby.session !== sessionName || standby.pane !== pane
        || await this.tmuxAdapter.standbyPaneIdentity(standby, true) !== standby.identity) {
        return { ok: false, code: "pane_not_found", message: "The recorded standby pane is not the same dead pane; nothing was started." };
      }
    } else {
      // #888: a person may have started something in the pane since keep_alive's check. Read here, before the pane is held,
      // and again inside each of the stop's signals, just before its `kill` (terminatePaneInPlace's `onlyIdleShell`).
      const onlyIdleShell = emptyShellRecheck ? (target: string) => verifyPaneEmptyShell({ target, tmux: this.tmuxAdapter,
        ...(this.listProcesses ? { listProcesses: this.listProcesses } : {}) }) : undefined;
      if (onlyIdleShell && !await onlyIdleShell(pane)) {
        return { ok: false, code: "pane_not_empty", message: `Pane ${pane} couldn't be confirmed to hold only its idle shell (something runs there, or it couldn't be read), so nothing was stopped.` };
      }
      const ended = await terminatePaneInPlace(this.tmuxAdapter, pane, this.paneExit, "The seat's process", inputTarget,
        { runtime, ...(terminal !== undefined ? { terminal } : {}), ...(onlyIdleShell ? { onlyIdleShell } : {}) });
      if (!ended.ok) return { ok: false, code: ended.code ?? "pane_process_not_ended", message: ended.message };
    }
    // #3870: the session's copy of the seat-folder variables follows this launch, as `env` gives them to the pane, so a later
    // bare respawn or a new pane doesn't start from the previous occupant's folder. After it has ended, so a failed stop
    // leaves the session as it was.
    const folderWarning = seatFolderEnvWarning(sessionName, await recordSeatFolderEnvInSession(this.tmuxAdapter, sessionName, env));
    shell ??= (await this.tmuxAdapter.getDefaultShell()) ?? "/bin/sh";
    // #5222: a login shell, as a fresh pane's is, so it reads the same startup files before the runtime launches into it.
    const respawned = await this.tmuxAdapter.respawnPane(inputTarget, shell,
      { ...(cwd ? { cwd } : {}), env, processLimitsMode: "recovery", loginShell: true, ...(removeEnv.length ? { removeEnv } : {}) });
    if (!respawned.ok) {
      return { ok: false, code: "pane_not_respawned", ...(folderWarning ? { warnings: [folderWarning] } : {}),
        message: `The seat's process in pane ${pane} ended, but a shell couldn't start there: ${respawned.message}` };
    }
    const warnings = [...(folderWarning ? [folderWarning] : []), ...(respawned.warnings ?? [])];
    return { ok: true, ...(warnings.length ? { warnings } : {}),
      ...(respawned.ok && respawned.processLimits ? { processLimits: respawned.processLimits } : {}) };
  }

  /**
   * Put each one-off name back to what the session would have had without it: `baseline` has the
   * value the spec or OpenRig set for it, and a name with none is unset (the server's own value, if
   * it has one, is what a later pane gets). `TMUX` and `TMUX_PANE` belong to tmux and are left alone.
   * Returns the names that could not be restored (every name is tried). The warning built from them
   * carries no value: tmux errors repeat the command line.
   */
  private async dropOneOffFromSession(session: string, names: string[], baseline: Record<string, string>): Promise<string[]> {
    const failed: string[] = [];
    for (const name of names) {
      if (name === "TMUX" || name === "TMUX_PANE") continue;
      try {
        const value = baseline[name];
        if (value !== undefined) await this.tmuxAdapter.setSessionEnv(session, name, value);
        else await this.tmuxAdapter.unsetSessionEnv(session, name);
      } catch {
        failed.push(name);
      }
    }
    return failed;
  }
}

/** tmux refused the seat's new session: one of that name is already on this daemon's tmux server. Every OpenRig home names a
 *  seat's session the same way, so it can be another home's, this home's own from an earlier run, or anyone's; the OPENRIG_HOME
 *  in its own environment tells which (tmuxSessionHome), and the message says what to do. The session itself is left as it is. */
async function existingSessionMessage(tmux: TmuxAdapter, name: string, home: string | undefined, seatsOwn = false): Promise<string> {
  const started = home ? await tmuxSessionHome((key) => tmux.getSessionEnv(name, key), home) : { owner: "unknown" as const };
  const lead = `tmux session "${name}" already exists on this daemon's tmux server`;
  const look = `Look at it with \`${tmuxAttachCommand(name)}\`; if it isn't needed, stop it with `
    + `\`${tmuxKillSessionCommand(name)}\`, then try again.`;
  // psmux, on native Windows, has no server of a home's own, so the isolation step isn't offered there.
  const isolate = "run `rig config set terminal.tmux_server isolated`, then restart this home's daemon (an OPENRIG_TMUX_SERVER set where the daemon starts wins over this setting: change it there instead)";
  if (started.owner === "other") {
    return `${lead}, started by another OpenRig home (${started.home}). Every home uses the same session names, so two homes on `
      + `one tmux server can't both run this seat; the other home's session was left alone. `
      + (tmux.isNativeWindows ? "Run one of the two homes at a time on this machine." : `Give this home its own tmux server: ${isolate}.`);
  }
  // This home's records hold an earlier session of this seat under that name: it's the seat's own, kept with its pane by
  // a stop or by a wake that didn't finish (a wake that can still resume it goes through the seat's resume, not here).
  if (started.owner === "this" && seatsOwn) {
    return `${lead}: it's this seat's own earlier session, kept with its pane by a stop or by a wake that didn't finish, so `
      + `a new one can't start beside it. Look at it with \`${tmuxAttachCommand(name)}\`; to start the seat again, stop it with `
      + `\`${tmuxKillSessionCommand(name)}\`, then launch the seat again.`;
  }
  if (started.owner === "this") {
    return `${lead}. This OpenRig home started it, but no seat in its records is bound to it, so it's left from an earlier run `
      + `(from before the home's database was reset, say). It was left running. ${look}`;
  }
  return `${lead}, and it doesn't name the OpenRig home that started it (you or another program may have made it, or an older `
    + `OpenRig). It was left running. ${look}`
    + (tmux.isNativeWindows ? "" : ` To keep this home's seats apart from other sessions, give it its own tmux server: ${isolate}.`);
}

/** #3870: the terminal step's warnings (a kept-pane takeover's folder warning) for a launch that then fails. Reads the field
 *  without `in`, so a result that isn't an object can't throw. */
function failedLaunchWarnings(result: unknown): { warnings?: string[] } {
  const warnings = (result as { warnings?: unknown } | null | undefined)?.warnings;
  return Array.isArray(warnings) && warnings.length ? { warnings } : {};
}

function compactEnv(input: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string" && value.length > 0) result[key] = value;
  }
  return result;
}
