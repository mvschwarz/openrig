// One native OMP launch, shared by the runtime adapter (fresh, resume and fork) and the legacy resume adapter.

import { randomUUID } from "node:crypto";
import nodePath from "node:path";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import { SEAT_ENV_KEYS_VAR, parseSeatEnvKeys } from "../domain/seat-env.js";
import type { OmpSeatLocation } from "../domain/omp-seat-location.js";
import { observeOmpApprovalMode, type AppliedLaunchObservation } from "../domain/permission-drift.js";
import { readPlatformEnv } from "../domain/platform-env.js";
import { listNativeProcesses, listNativeProcessesOrThrow } from "../domain/native-process-lineage.js";
import {
  OMP_LAUNCH_CONFIG, buildOmpLaunchCommand, buildPendingOmpSeatState, buildWindowsOmpLaunch, ompSeatPaths,
  parseOmpSeatState, type OmpLaunchOpts, type OmpSeatPaths, type OmpSeatState,
} from "./omp-seat-protocol.js";

/** The pane's foreground command while no agent runs in it. psmux reports its PowerShell (or cmd) pane again once a
 *  native OMP child exits. */
export const OMP_SHELL_COMMANDS: ReadonlySet<string> = new Set(["bash", "fish", "nu", "sh", "tmux", "zsh", "dash", "ksh", "cmd", "powershell", "pwsh"]);

export function paneAtShell(command: string | null | undefined): boolean {
  return OMP_SHELL_COMMANDS.has((command ?? "").replace(/^-/, "").replace(/\.exe$/i, "").toLowerCase());
}

/** Every live process under the pane's own process, whatever its depth. Null when that can't be read: the pane's process
 *  has no PID, or the process table can't be listed (`listProcesses` rejects). An unread table is not an empty one. */
export async function paneDescendants(tmux: TmuxAdapter, target: string, listProcesses: typeof listNativeProcesses): Promise<Set<number> | null> {
  const panePid = await tmux.getPanePid(target);
  if (!panePid) return null;
  let rows: Awaited<ReturnType<typeof listNativeProcesses>>;
  try { rows = (await listProcesses()).filter((row) => row.state !== "Z"); } catch { return null; }
  const found = new Set<number>();
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (!found.has(row.pid) && (row.ppid === panePid || found.has(row.ppid))) { found.add(row.pid); grew = true; }
    }
  }
  return found;
}

/** Where a pane stands after a launch was sent: `returned` to its shell, still `running` something, or `unknown` because
 *  the processes under it couldn't be read. */
export type PaneShellState = "returned" | "running" | "unknown";

/** The pane is back at its shell: its foreground command is a shell AND nothing lives under the pane's process but what
 *  was there before the launch (`idle`, the pane's own shell). A shell-named foreground alone is not enough, because a
 *  `launch_wrapper` such as `pwsh -File wrap.ps1` is that shell while it is still starting OMP. A baseline or a census
 *  that couldn't be read leaves the answer `unknown`, never `returned`. */
export async function paneShellState(tmux: TmuxAdapter, target: string, listProcesses: typeof listNativeProcesses, idle: ReadonlySet<number> | null): Promise<PaneShellState> {
  if (!paneAtShell(await tmux.getPaneCommand(target))) return "running";
  const now = await paneDescendants(tmux, target, listProcesses);
  if (!idle || !now) return "unknown";
  return [...now].every((pid) => idle.has(pid)) ? "returned" : "running";
}

/** `read`'s result, or `fallback` when it hasn't finished within `ms`. */
async function withinMs<T>(read: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); })]);
  } finally { clearTimeout(timer); }
}

function wellFormedPluginName(id: string): boolean {
  try { return encodeURIComponent(decodeURIComponent(id)) === id; } catch { return false; }
}

export interface OmpLaunchFsOps {
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  /** Relative paths of every file under a directory. Absent, or a throw, reads as an empty directory. */
  listFiles?(dirPath: string): string[];
}

export interface OmpSeatLauncherDeps {
  tmux: TmuxAdapter;
  fsOps: OmpLaunchFsOps;
  /** Root under which every OMP seat gets its own home. Typically <OPENRIG_HOME>/state/omp. */
  stateRoot: string;
  seatLocation?: (sessionName: string) => OmpSeatLocation;
  seatSkillsRootForSession?: (sessionName: string) => string | undefined;
  /** Non-reserved env variable names declared in rig/member `env:` for this seat, forwarded from the pane shell. */
  seatEnvKeys?: (nodeId: string | undefined, sessionName: string) => readonly string[];
  /** Absolute path to the seat extension the daemon ships (assets/omp/openrig-seat.js). */
  seatExtensionPath: string;
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  /** The process table behind "the pane is back at its shell". Absent: the OS table. A rejection means the table couldn't
   *  be read, which is not the same as an empty one. */
  listProcesses?: typeof listNativeProcesses;
  /** `omp` resolved on the daemon's launch PATH, when it is there. Absent: the pane's own PATH finds it. */
  resolveOmpExecutable?: () => string | undefined;
  /** Where the extension writes this seat's context usage, for the context monitor. */
  contextSidecarPath?: (sessionName: string) => string;
  /** The interpreter a selected plugin's hook scripts run with. Absent: `node` on the seat's PATH. */
  nodeExecutable?: string;
  sleep?: (ms: number) => Promise<void>;
  /** The monotonic clock behind the startup limit. Absent: `performance.now`. */
  monotonicMs?: () => number;
  newLaunchId?: () => string;
  now?: () => string;
  pollMs?: number;
  maxWaitMs?: number;
}

export interface OmpLaunchRequest {
  sessionName: string;
  cwd: string;
  model?: string | null;
  effort?: string | null;
  seatSkillsRoot?: string;
  launchPosture?: "floor" | "full_bypass" | "auto";
  launchWrapper?: readonly string[];
  beforeNativeDispatch?: () => boolean;
  nodeId?: string;
  generation?: string;
  /** Exact session file to reopen. */
  sessionFile?: string;
  /** Session file to fork into a new session. */
  forkRef?: string;
}

export type OmpLaunchOutcome =
  | { ok: true; state: OmpSeatState; appliedLaunch: AppliedLaunchObservation; warnings?: string[] }
  | { ok: false; reason: "send_failed" | "exited" | "session_not_found" | "timeout"; message: string; evidence?: string };

export class OmpSeatLauncher {
  readonly stateRoot: string;
  private readonly tmux: TmuxAdapter;
  private readonly fs: OmpLaunchFsOps;
  private readonly deps: OmpSeatLauncherDeps;
  private readonly sleep: (ms: number) => Promise<void>;
  /** The pane's contents before each seat's latest launch command went in, for telling a wrapper that is still starting
   *  OMP from a pane that is back at its shell. Null: they couldn't be read. */
  private readonly startingPanes = new Map<string, { launchId: string; idle: ReadonlySet<number> | null }>();

  constructor(deps: OmpSeatLauncherDeps) {
    this.deps = deps;
    this.tmux = deps.tmux;
    this.fs = deps.fsOps;
    this.stateRoot = deps.stateRoot;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private processLister(): typeof listNativeProcesses {
    return this.deps.listProcesses ?? listNativeProcessesOrThrow;
  }

  /** Where the pane stands for a launch this launcher sent whose sidecar hasn't reported ready. Undefined when the
   *  launch (`launchId`) wasn't sent by this launcher, so nothing is known about what the pane held before it. */
  async startingPaneState(sessionName: string, target: string, launchId: string): Promise<PaneShellState | undefined> {
    const started = this.startingPanes.get(sessionName);
    if (started?.launchId !== launchId) return undefined;
    return paneShellState(this.tmux, target, this.processLister(), started.idle);
  }

  location(sessionName: string): OmpSeatLocation {
    return this.deps.seatLocation?.(sessionName) ?? { storageSession: sessionName, canonicalSession: sessionName };
  }

  paths(sessionName: string): OmpSeatPaths {
    return ompSeatPaths(this.stateRoot, this.location(sessionName).storageSession);
  }

  /** The seat's sidecar; null when absent or unparseable. */
  readState(sessionName: string): OmpSeatState | null {
    const { statePath } = this.paths(sessionName);
    if (!this.fs.exists(statePath)) return null;
    try {
      return parseOmpSeatState(this.fs.readFile(statePath));
    } catch {
      return null;
    }
  }

  /** Only the last successful selection can load. Retained files from deselected plugins are not executable roots. */
  readPluginSelection(sessionName: string): { roots: string[]; warning?: string } {
    const { pluginsDir, selectedPluginsPath } = this.paths(sessionName);
    let raw: string;
    try {
      raw = this.fs.readFile(selectedPluginsPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { roots: [] };
      return { roots: [], warning: `OMP could not read plugin selection ${selectedPluginsPath}: ${String(error)}` };
    }
    try {
      const ids: unknown = JSON.parse(raw);
      if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string" && id.length > 0
        && id !== "." && id !== ".." && nodePath.basename(id) === id && wellFormedPluginName(id))) {
        throw new Error("expected an array of valid plugin directory names");
      }
      const roots = [...new Set(ids)].sort().map(id => nodePath.join(pluginsDir, id))
        .filter(root => this.fs.exists(nodePath.join(root, "package.json")));
      return { roots };
    } catch (error) {
      return { roots: [], warning: `OMP could not read plugin selection ${selectedPluginsPath}: ${String(error)}` };
    }
  }

  pluginRoots(sessionName: string): string[] {
    return this.readPluginSelection(sessionName).roots;
  }

  skillRoot(sessionName: string): string | undefined {
    return this.deps.seatSkillsRootForSession?.(sessionName);
  }

  async launch(request: OmpLaunchRequest): Promise<OmpLaunchOutcome> {
    const { sessionName } = request;
    request = { ...request, seatSkillsRoot: request.seatSkillsRoot ?? this.skillRoot(sessionName) };
    if (request.launchWrapper?.length && !this.deps.seatLaunchEnvironment) {
      return { ok: false, reason: "send_failed", message: "launch_wrapper support unavailable; no agent started." };
    }
    const paths = this.paths(sessionName);
    this.fs.mkdirp(paths.agentDir);
    this.fs.mkdirp(paths.sessionsDir);
    // Stock OMP discovers skills/ beneath explicit extension-package roots. Keep native user settings intact.
    if (request.seatSkillsRoot) this.fs.mkdirp(request.seatSkillsRoot);
    this.fs.writeFile(paths.launchConfigPath, OMP_LAUNCH_CONFIG);

    // Scope this attempt before anything is typed: only a sidecar the new OMP process stamps with this id counts.
    const launchId = (this.deps.newLaunchId ?? randomUUID)();
    const now = this.deps.now ?? (() => new Date().toISOString());

    const approvalMode = request.launchPosture === "full_bypass" ? "yolo" : "always-ask";
    const appliedLaunch = { ...observeOmpApprovalMode(`--approval-mode ${approvalMode}`), runtime: "omp-tui" };
    let ompCommand = "omp";
    try {
      ompCommand = this.deps.resolveOmpExecutable?.() ?? "omp";
    } catch {
      // Not on the daemon's launch PATH: leave it to the pane's.
    }
    const selection = this.readPluginSelection(sessionName);
    const declaredSeatEnvKeys = new Set<string>();
    if (this.deps.seatEnvKeys) {
      try {
        for (const key of this.deps.seatEnvKeys(request.nodeId, sessionName)) declaredSeatEnvKeys.add(key);
      } catch { /* Stored seat env unavailable; keep session marker names if present. */ }
    }
    if (typeof this.tmux.getSessionEnv === "function") {
      try {
        for (const key of parseSeatEnvKeys(await this.tmux.getSessionEnv(sessionName, SEAT_ENV_KEYS_VAR))) {
          declaredSeatEnvKeys.add(key);
        }
      } catch { /* Unreadable session env leaves one-off names omitted. */ }
    }
    const launch: OmpLaunchOpts = {
      ompCommand,
      paths,
      seatSkillsRoot: request.seatSkillsRoot,
      cwd: request.cwd,
      launchId,
      seatExtensionPath: this.deps.seatExtensionPath,
      pluginRoots: selection.roots,
      model: request.model ?? undefined,
      thinking: request.effort ?? undefined,
      approvalMode,
      sessionFile: request.sessionFile,
      forkRef: request.forkRef,
      contextSidecarPath: this.deps.contextSidecarPath?.(this.location(sessionName).canonicalSession),
      nodeExecutable: this.deps.nodeExecutable,
      seatEnvKeys: [...declaredSeatEnvKeys],
    };
    // The seat launch environment puts the seat's identity and the paired `rig` in front; without it the pane's own
    // environment, which the node launcher already set, is what the command forwards. A native Windows pane runs
    // PowerShell, which starts OMP directly from the same options.
    const native = this.tmux.isNativeWindows;
    let command: string;
    try {
      const bare = native ? "" : buildOmpLaunchCommand(launch);
      command = this.deps.seatLaunchEnvironment
        ? await this.deps.seatLaunchEnvironment.command(sessionName, bare, {
          nodeId: request.nodeId, generation: request.generation, runtime: "omp-tui", launchWrapper: request.launchWrapper,
          ...(native ? { nativeOmp: launch } : {}),
        }) : native ? buildWindowsOmpLaunch(launch, { searchPath: readPlatformEnv(process.env, "PATH", "win32") ?? "",
          pathExt: readPlatformEnv(process.env, "PATHEXT", "win32"), resolveCwd: process.cwd() }) : bare;
    } catch {
      return { ok: false, reason: "send_failed", message: "OMP launch environment unavailable; no agent started." };
    }
    // Always staged: on POSIX /bin/sh runs it from a private script, whatever shell the pane has, and exec replaces that
    // sh; psmux stages it as a PowerShell script.
    const wanted = request.sessionFile ?? request.forkRef;
    const priorPane = wanted ? await this.tmux.capturePaneContent(sessionName, 40).catch(() => null) : null;
    // What the pane holds before the launch goes in is read first: the selection can change during that read, and nothing
    // awaited sits between the last selection check and the first input.
    const idle = await paneDescendants(this.tmux, sessionName, this.processLister());
    const beforeInput = request.beforeNativeDispatch;
    if (beforeInput && !beforeInput()) {
      return { ok: false, reason: "send_failed", message: "OMP launch selection changed before dispatch." };
    }
    this.fs.writeFile(paths.statePath, JSON.stringify(buildPendingOmpSeatState(launchId, now())));
    this.startingPanes.set(sessionName, { launchId, idle });
    const sent = await this.tmux.sendShellCommand(sessionName, command,
      beforeInput ? () => { if (!beforeInput()) throw new Error("OMP launch selection changed before input"); } : undefined, { execInScript: true });
    if (!sent.ok) return { ok: false, reason: "send_failed", message: `Failed to send launch command: ${sent.message}` };

    const outcome = await this.waitForSeat(sessionName, launchId, appliedLaunch, wanted, priorPane, idle);
    return outcome.ok && selection.warning ? { ...outcome, warnings: [selection.warning] } : outcome;
  }

  /** Wait for THIS attempt's sidecar, for at most `maxWaitMs` of elapsed time, the pane's process reads included. A pane
   *  that returns to its shell first (not one whose shell-named `launch_wrapper` is still starting OMP) means OMP exited
   *  without loading the extension: a session it couldn't find, a bad flag, or a binary that isn't there. */
  private async waitForSeat(sessionName: string, launchId: string, appliedLaunch: AppliedLaunchObservation, wanted: string | undefined, priorPane: string | null, idle: ReadonlySet<number> | null): Promise<OmpLaunchOutcome> {
    const pollMs = Math.max(this.deps.pollMs ?? 250, 1);
    const maxWaitMs = this.deps.maxWaitMs ?? 20_000;
    const clock = this.deps.monotonicMs ?? (() => performance.now());
    const startedAt = clock();
    // The staged script needs a moment to replace the shell; before that a shell in the foreground is expected.
    const shellGraceMs = 3_000;
    const shellReadEveryMs = 4 * pollMs;
    let lastShellRead: number | null = null;
    let shellSeen = 0;
    for (;;) {
      const state = this.readState(sessionName);
      if (state?.launchId === launchId) {
        if (state.exited) {
          return { ok: false, reason: "exited", message: `OMP exited during startup (code ${state.exited.code ?? "unknown"})`, evidence: await this.paneTail(sessionName) };
        }
        if (state.ready) return { ok: true, state, appliedLaunch };
      }
      const elapsed = clock() - startedAt;
      if (elapsed >= maxWaitMs) return { ok: false, reason: "timeout", message: "timed out waiting for OMP to report ready" };
      if (elapsed >= shellGraceMs && (lastShellRead === null || elapsed - lastShellRead >= shellReadEveryMs)) {
        lastShellRead = elapsed;
        // Only two successful observations of the shell count. A reading that failed, or that didn't finish in the time
        // left, confirms nothing.
        const observed = await withinMs(paneShellState(this.tmux, sessionName, this.processLister(), idle), maxWaitMs - elapsed, "unknown");
        shellSeen = observed === "returned" ? shellSeen + 1 : 0;
        if (shellSeen >= 2) {
          const pane = (await this.tmux.capturePaneContent(sessionName, 40)) ?? "";
          const evidence = pane.split("\n").filter((line) => line.trim()).slice(-12).join("\n");
          const diagnostic = wanted ? `Error: Session "${wanted}" not found.` : null;
          return diagnostic && priorPane !== null && !priorPane.includes(diagnostic) && pane.includes(diagnostic)
            ? { ok: false, reason: "session_not_found", message: "OMP reports that the requested session does not exist", evidence }
            : { ok: false, reason: "exited", message: "OMP exited during startup, before it reported ready", evidence };
        }
      }
      const left = maxWaitMs - (clock() - startedAt);
      // A process read can consume the remaining budget. Check the sidecar once more before timing out.
      if (left > 0) await this.sleep(Math.min(pollMs, left));
    }
  }

  private async paneTail(sessionName: string): Promise<string> {
    const pane = (await this.tmux.capturePaneContent(sessionName, 40)) ?? "";
    return pane.split("\n").filter((line) => line.trim()).slice(-12).join("\n");
  }
}
