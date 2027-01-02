// #3766 — in-place restart of one Claude Code seat, driven through the public SeatLifecycleService surface against a fake
// tmux, process table, Claude launcher and OS reads. The real pane identity and resume-rotation checks run on those fakes.
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import fs from "node:fs";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import os from "node:os";
import nodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

// The OS's by-pid path read is faked too, so a row without a path never reads this machine's processes: it answers only
// the paths a test puts here.
const osPaths = vi.hoisted(() => new Map<number, string>());
vi.mock("../src/domain/native-process-executable.js", () => ({
  readNativeExecutablePaths: async (pids: number[]) => new Map(pids.filter((pid) => osPaths.has(pid)).map((pid) => [pid, osPaths.get(pid)!] as const)),
}));
afterEach(() => osPaths.clear());
// The shared process table and a census begun now, as the restart reads them when it's given no lister of its own (as the
// daemon builds it). A test can stand in for either; otherwise each is the real read.
const processTable = vi.hoisted(() => ({ shared: null as null | (() => NativeProcessRow[]), now: null as null | (() => NativeProcessRow[]) }));
vi.mock("../src/domain/process-table.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/domain/process-table.js")>();
  return {
    ...actual,
    readProcessTable: () => (processTable.shared ? Promise.resolve(processTable.shared()) : actual.readProcessTable()),
    readProcessTableCensusNow: () => (processTable.now ? Promise.resolve({ rows: processTable.now(), permissionHiddenPids: [] }) : actual.readProcessTableCensusNow()),
  };
});
afterEach(() => { processTable.shared = null; processTable.now = null; });
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import type { StatusLineDecision } from "../src/domain/types.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { HarnessLaunchResult, NodeBinding } from "../src/domain/runtime-adapter.js";
import type { ClaudeLauncherEvidence, ClaudeRestartIo } from "../src/domain/claude-restart-in-place.js";
import { isCustomLauncherScript, launcherTarget, resolveClaudeLauncher, type ClaudeLaunchRecord } from "../src/domain/claude-launch-record.js";
import { reconstructedLauncher } from "../src/domain/claude-restart-in-place.js";
import type { OwnedSettingSelection } from "../src/domain/claude-restart-compose.js";
import { seatRigLinkPath } from "../src/domain/seat-launch-environment.js";
import { setDaemonRigCliForTest } from "../src/domain/seat-rig-cli.js";
import { compileRoleMcp, type RoleMcpReader } from "../src/domain/role-mcp.js";

const LSTART = "Mon Oct 12 21:00:00 2026";
const LATER = "Mon Oct 12 21:05:00 2026";
/** The start of each later relaunch's replacement, after the first's (pid 300 at LATER). */
const LATER_STARTS = ["Mon Oct 12 21:10:00 2026", "Mon Oct 12 21:15:00 2026"];
const TOKEN = "11111111-1111-4111-8111-111111111111";
const ROTATED = "22222222-2222-4222-8222-222222222222";
const OLD = "33333333-3333-4333-8333-333333333333";
const SEAT = "dev-claude@r";
const CLAUDE = "/usr/local/bin/claude";
/** The running Claude's config directory goes with the resume, as the relaunch passes it (the pane's shell may not have it). */
const RECOVERY = `env CLAUDE_CONFIG_DIR='/home/u/.claude-seat' '${CLAUDE}' --resume '${TOKEN}'`;

type Shape = "shell_backed" | "direct_native";

interface WorldOptions {
  roleMcp?: RoleMcpReader;
  openrigMcpOptOut?: true;
  statusLineDecision?: StatusLineDecision | null;
  claudeDenyInsteadOfPrompting?: boolean | null;
  claudeNotesFolder?: string | null;
  appliedLaunch?: ReturnType<typeof observeClaudePermission>;
  shape?: Shape;
  /** Awaited as the restart sends Claude its TERM: the restart is under way (#4628). */
  onSignal?: () => Promise<void>;
  /** Awaited as the relaunch starts on its way to the pane (the shell-backed send, or the direct respawn), before the
   *  pane has it: where the production adapter awaits its pane and staging reads. */
  onDispatch?: () => Promise<void>;
  /** The daemon's delivery guard on the tmux adapter, as production has it: the restart then runs under the seat's
   *  lifecycle lease. */
  guarded?: boolean;
  /** The running Claude's options after the binary (its --resume is added from `runningToken`). */
  runningOptions?: string[];
  /** The conversation the running Claude's command line names (default: the stored one). */
  runningToken?: string;
  /** The agent exited (a crash): the pane holds only its own idle shell, which owns the foreground. */
  agentExited?: boolean;
  /** The rig's and seat's names (default "r" and SEAT): a restored seat can keep a name the shell reads as several words. */
  names?: { rig: string; seat: string };
  /** Claude suspended with Ctrl+Z: the shell owns the foreground, and the stopped Claude is still its child. */
  agentSuspended?: boolean;
  /** The launcher evidence the restart reads; default: reconstructed (never retained), as in slice 01's production. */
  launcher?: Partial<ClaudeLauncherEvidence>;
  /** The target file's ctime, in ms; default one minute before the running Claude started. */
  targetCtimeMs?: number | null;
  selection?: OwnedSettingSelection;
  /** The running Claude ignores TERM and KILL. */
  ignoresSignals?: boolean;
  /** After the stop: the seat's pane is gone (list-panes names none), or list-panes fails. */
  /** The pane after the stop: gone (its session positively absent), unreadable (list-panes throws), or unreachable (the
   *  adapter's empty list when tmux doesn't answer, with the session probe reporting the transport unavailable). */
  paneAfterStop?: "gone" | "unreadable" | "unreachable";
  /** A Claude that ignored TERM exits just before its KILL is checked: nothing is killed. */
  exitsBeforeKill?: boolean;
  /** The resume's own proof in the pane. */
  launch?: HarnessLaunchResult;
  /** What the replacement's first hook records, if anything. */
  hook?: { token: string; source?: string; process?: { pid: number; startedAt: string } };
  /** The process table can't be read after the stop. */
  unreadableAfterStop?: boolean;
  /** The running Claude has no CLAUDE_CONFIG_DIR of its own (the default config). */
  noConfigDir?: boolean;
  /** Direct: the process table can't be read after the stop until the restart looks at the pane again. */
  unreadableUntilPaneCheck?: boolean;
  /** Another seat on the same tmux server, whose panes and processes the restart must leave alone. */
  sibling?: boolean;
  savedModel?: string;
  /** Before the restart: the stored conversation came from a rotation that the running process's own hook recorded. */
  storedByRotation?: boolean;
  respawnFails?: boolean;
  remainOnExit?: string | null;
  /** The pane runs a `claude` launcher shim that spawns Claude (node running Claude's entry script) rather than exec it:
   *  shell-backed, shim 200 under the shell with Claude 201; direct, shim 100 as the pane's process with Claude 101. */
  shim?: boolean;
  /** Direct, under a shim: the Claude the shim started ignores TERM and KILL. */
  shimChildSurvives?: boolean;
  /** Between the plan's observation and the stop's first signal (the command is built then): the pane's Claude becomes
   *  another process with the same pid (`process`), or the pane moves to another tmux session or server (`terminal`). */
  changesBeforeStop?: "process" | "terminal";
  /** The pane's terminal can't be read. */
  terminalUnreadable?: boolean;
  /** The running Claude has children whose arguments mention claude without being Claude: the bridge's hook waiter and a
   *  plugin's MCP server under ~/.claude. A signal never reaches them, as a stop never signals them. */
  claudeChildren?: boolean;
  /** A managed seat (an explicit `auto` selection) whose recorded folder is this. */
  managedCwd?: string;
  /** Shell-backed: Claude exits, but the pane's foreground doesn't return to its shell. */
  shellNotBack?: boolean;
  /** Direct: the pane can't be held with remain-on-exit. */
  holdFails?: boolean;
  /** The folders the running Claude and the pane's shell run in (default /work for both). */
  cwd?: { claude?: string; shell?: string };
  /** The target's version can't be read. */
  versionUnreadable?: boolean;
  /** The running Claude's environment as the OS reads it; null: unreadable. Default: readable, empty. */
  seatEnv?: Record<string, string> | null;
  /** Once the replacement's (pid 300's) environment is read, pid 300's row has another start time: a pid reused. */
  replacementPidReusedAtEnvRead?: boolean;
  /** No lister of its own, as the daemon builds the restart: process reads go to the shared table and to a census begun now
   *  (processTable). Once pid 300 is reused at its environment read, the shared table keeps listing the processes as they
   *  were before it (a read under way since then), while a census begun now shows the reuse. */
  defaultLister?: boolean;
  /** What a file answers to --version when asked in the seat's environment, where that differs from `versions`. */
  versionsInSeatEnv?: Record<string, string>;
  /** #3766 slice 03: what the running Claude's launch recorded (for the verified process unless `pid` says otherwise). */
  launchRecord?: Partial<ClaudeLaunchRecord>;
  /** What each launcher selects now (default: itself, not a script). */
  launcherNow?: Record<string, { target: string; customScript: boolean } | null>;
  /** Each file's `--version` now (default 2.1.300). */
  versions?: Record<string, string | null>;
  /** The target file is replaced between the plan's version read and the relaunch. */
  targetReplacedAtLaunch?: boolean;
  /** The OS's file for the replacement (default CLAUDE, as for the running Claude). */
  replacementExecutable?: string;
  /** The target file is replaced while the run reads its version (the second read): after the run's stamp, before its read. */
  targetReplacedDuringRunRead?: boolean;
  /** The file the running Claude (and each replacement) runs, named as its argv[0] and by the OS (default CLAUDE). */
  runningFile?: string;
  /** The launcher is read from real files: the real reconstruction and launcher targets. */
  realLauncher?: boolean;
  /** The running Claude's own PATH (its environment as the OS reads it), for the real launcher resolver. */
  processPath?: string;
  /** The TERM's check holds, then the signal command itself fails: afterwards the chain is gone, partly running (a shim's
   *  launcher left, with `shim`), or the process table can't be read. */
  termFails?: "gone" | "partial" | "unreadable" | "whole" | "exitsInWindow" | "zombie" | "zombieMix";
  /** After a TERM Claude ignores (with `ignoresSignals`), the KILL's check holds and its command fails. */
  killFails?: boolean | "exitsInWindow";
  /** The adapter refuses before it calls the restart's check (the seat's pane identity unavailable or changed). */
  guardRefusesEarly?: "TERM" | "KILL";
  /** The replacement's own file (CLAUDE) is replaced while its --version is read, after the restart's relaunch. */
  replacementChangedDuringRead?: boolean;
  /** Once the restart records the replacement's launch (after its pane check), pid 300's row is this: another start time
   *  (a recycled pid) or the same one, running the given file. */
  pid300After?: { startedAt: "other" | "same"; executablePath: string }
    /** The row has no path, so the OS's by-pid read names `osPath`; the next process read shows another start time
     *  (`"changesAfterPathRead"`, a pid reused right after the path read) or the same one. */
    | { startedAt: "changesAfterPathRead" | "sameAfterPathRead"; osPath: string };
  /** Building the restart command throws (before anything is stopped). */
  buildThrows?: boolean;
}

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

function shellRow(pid: number, tpgid: number): NativeProcessRow {
  return { pid, ppid: 1, pgid: pid, tpgid, executableName: "bash", command: "-bash", startedAt: LSTART };
}
function claudeRow(pid: number, ppid: number, args: string[], startedAt = LSTART, pgid = pid): NativeProcessRow {
  return { pid, ppid, pgid, tpgid: pgid, executableName: "claude", executablePath: CLAUDE, command: [CLAUDE, ...args].join(" "), startedAt };
}

function world(options: WorldOptions = {}) {
  const shape = options.shape ?? "shell_backed";
  // The delivery guard's tables come with every migration.
  const db = options.guarded ? cloneAllMigrationsTestDb() : createFullTestDb();
  dbs.push(db);
  const seatName = options.names?.seat ?? SEAT;
  const rigRepo = new RigRepository(db);
  const sessionRegistry = new SessionRegistry(db);
  let pid300Swapped = false;
  let pid300Reads = 0;
  if (options.pid300After) {
    const record = sessionRegistry.recordClaudeLaunch.bind(sessionRegistry);
    sessionRegistry.recordClaudeLaunch = ((...args: Parameters<typeof record>) => {
      if (args[1].by === "restart_in_place") pid300Swapped = true;
      return record(...args);
    }) as typeof record;
  }
  const eventBus = new EventBus(db);
  const rig = rigRepo.createRig(options.names?.rig ?? "r");
  const node = rigRepo.addNode(rig.id, "dev.claude", { runtime: "claude-code", cwd: options.managedCwd ?? "/work", ...(options.savedModel ? { model: options.savedModel } : {}) });
  if (options.managedCwd) new NativePermissionStore(db).write(node.id, { runtime: "claude-code", mode: "auto" } as never, "test", "a managed seat");
  if (options.sibling) {
    const other = rigRepo.addNode(rig.id, "dev.other", { runtime: "claude-code", cwd: "/work" });
    const otherSession = sessionRegistry.registerSession(other.id, "dev-other@r");
    sessionRegistry.updateStatus(otherSession.id, "running");
    sessionRegistry.updateBinding(other.id, { attachmentType: "tmux", tmuxSession: "dev-other@r", tmuxPane: "%2" });
  }
  // A name kept from an earlier binding registers as a restore's launch does (keptBoundName): a launched seat.
  const session = options.names ? sessionRegistry.registerSession(node.id, seatName, "initial", undefined, { keptBoundName: true })
    : sessionRegistry.registerSession(node.id, seatName);
  if (options.launchRecord) {
    const verified = (options.shape ?? "shell_backed") === "shell_backed" ? (options.shim ? 201 : 200) : (options.shim ? 101 : 100);
    sessionRegistry.recordClaudeLaunch(session.id, { pid: verified, startedAt: LSTART, launcher: CLAUDE, launcherHow: "`claude` looked up on its own PATH",
      executable: CLAUDE, version: "2.1.300", by: "startup", recordedAt: "2026-10-12T19:00:00.000Z", ...options.launchRecord });
  }
  sessionRegistry.updateStatus(session.id, "running");
  sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: seatName, tmuxPane: "%1" });
  if (options.storedByRotation) {
    // OpenRig launched the running Claude to resume OLD; its first hook said Claude continued OLD as TOKEN.
    sessionRegistry.updateResumeToken(session.id, "claude_id", OLD, "scrape");
    sessionRegistry.recordResumeLaunch(session.id, OLD);
    const running = { pid: (options.shape ?? "shell_backed") === "shell_backed" ? 200 : 100, startedAt: LSTART };
    sessionRegistry.recordResumeLaunchProcess(session.id, OLD, running);
    sessionRegistry.recordHookSessionIdentity(session.id, "claude_id", TOKEN, { source: "resume", currentGeneration: true, resumeLaunch: OLD,
      launchedProcess: running });
  } else {
    sessionRegistry.updateResumeToken(session.id, "claude_id", TOKEN, "scrape");
  }

  const runningOptions = options.runningOptions ?? ["--model", "opus", "--permission-mode", "auto"];
  const runningArgs = ["--resume", options.runningToken ?? (options.storedByRotation ? OLD : TOKEN), ...runningOptions];
  const top = shape === "shell_backed" ? 200 : 100;
  const siblingRows: NativeProcessRow[] = options.sibling ? [shellRow(500, 600), claudeRow(600, 500, ["--resume", OLD])] : [];
  const shimChild = (pid: number, ppid: number): NativeProcessRow => ({ pid, ppid, pgid: ppid, tpgid: ppid, executableName: "node",
    command: ["node", "/opt/claude-code/cli.js", ...runningArgs].join(" "), startedAt: LSTART });
  // Children of the running Claude that only mention claude in their arguments: never waited on, never signalled.
  const verified = shape === "shell_backed" ? 200 : 100;
  const claudeChildren: NativeProcessRow[] = options.claudeChildren ? [
    { pid: 700, ppid: verified, pgid: verified, tpgid: verified, executableName: "node", command: "node /opt/openrig/assets/claude-hook-bridge.cjs waiter", startedAt: LSTART },
    { pid: 701, ppid: verified, pgid: verified, tpgid: verified, executableName: "node", command: "node /home/u/.claude/plugins/cache/tools/server.js --stdio", startedAt: LSTART },
  ] : [];
  const asRunningFile = (row: NativeProcessRow): NativeProcessRow => !options.runningFile || row.executablePath !== CLAUDE ? row
    : { ...row, executablePath: options.runningFile, command: row.command.replace(CLAUDE, options.runningFile) };
  let rows: NativeProcessRow[] = shape === "shell_backed"
    ? options.shim
      ? [shellRow(100, 200), claudeRow(200, 100, runningArgs), shimChild(201, 200), ...siblingRows]
      : [shellRow(100, 200), claudeRow(200, 100, runningArgs), ...claudeChildren, ...siblingRows]
    : options.shim
      ? [claudeRow(100, 1, runningArgs), shimChild(101, 100), ...siblingRows]
      : [claudeRow(100, 1, runningArgs), ...claudeChildren, ...siblingRows];
  rows = rows.map(asRunningFile);
  if (options.agentExited) rows = [shellRow(100, 100)];
  if (options.agentSuspended) rows = [shellRow(100, 100), { ...claudeRow(200, 100, runningArgs), tpgid: 100, state: "T" } as NativeProcessRow];
  let authLabel = "team-sub";
  let authFile = "/home/u/.tokens/team-sub";
  /** The Claude processes still running when each resume was dispatched. */
  const runningAtDispatch: number[][] = [];
  const claudePids = () => rows.filter((row) => /claude/.test(row.command) && ![600, 700, 701].includes(row.pid)).map((row) => row.pid);
  let paneCommand = options.agentExited || options.agentSuspended ? "bash" : "claude";
  let dead = false;
  let relaunched = false;
  let stopped = false;
  let paneChecked = false;
  let remainOnExit: string | null = options.remainOnExit ?? null;
  const calls: string[] = [];
  const builds: Array<{ args: readonly string[]; liveArgs?: readonly string[]; resumeToken: string; executable: string; configDir: string | null | undefined; cwd?: string;
    mcpEnv?: Readonly<Record<string, string>>; claudeMcp?: "none"; claudeSideload?: false }> = [];
  const respawns: Array<Record<string, unknown>> = [];
  /** The occupant generation each launch step was given (the replacement's OPENRIG_OCCUPANT_GENERATION). */
  const launchGenerations: Array<[string, string | undefined]> = [];

  let relaunches = 0;
  const relaunch = () => {
    // The first replacement is pid 300 at LATER; each later one is a new process.
    const pid = 300 + 10 * relaunches, startedAt = relaunches === 0 ? LATER : LATER_STARTS[relaunches - 1]!;
    relaunches++;
    const replacement = { ...asRunningFile(shape === "shell_backed" ? claudeRow(pid, 100, ["--resume", TOKEN, ...runningOptions], startedAt)
      : claudeRow(pid, 1, ["--resume", TOKEN, ...runningOptions], startedAt)), ...(options.replacementExecutable ? { executablePath: options.replacementExecutable } : {}) };
    if (options.roleMcp) {
      const args = [CLAUDE, ...builds[builds.length - 1]!.args, "--resume", TOKEN];
      replacement.command = args.join(" ");
      rows = [...(shape === "shell_backed" ? [shellRow(100, pid)] : []), { ...replacement, argv: args }, ...siblingRows];
    } else {
      rows = [...(shape === "shell_backed" ? [shellRow(100, pid)] : []), replacement, ...siblingRows];
    }
    relaunched = true;
    paneCommand = "claude";
    dead = false;
    // The replacement's first hook, as the hook route records it.
    if (options.hook) {
      sessionRegistry.recordHookSessionIdentity(session.id, "claude_id", options.hook.token, { source: options.hook.source ?? "resume",
        currentGeneration: true, resumeLaunch: TOKEN, launchedProcess: options.hook.process ?? { pid: 300, startedAt: LATER } });
    }
  };

  let panePidFails = false;
  let tableUnreadable = false;
  /** Pids that exit once the restart sleeps after a failed signal that did reach Claude: tied to the polling sleep, so only
   *  the bounded wait (a sleep, then another read) sees them gone, and a missing or shortened wait fails the test. */
  let exitOnSleep: number[] = [];
  const sleep = async () => {
    if (!exitOnSleep.length) return;
    const gone = exitOnSleep;
    exitOnSleep = [];
    rows = [{ ...shellRow(900, 900), command: "sshd" }, ...rows.filter((row) => !gone.includes(row.pid) && row.pid !== 900)];
    if (shape === "shell_backed") paneCommand = "bash"; else if (gone.includes(100)) dead = true;
  };
  /** The reads of the other Claude seat (%2, pid 600): its pane pid and its config dir. */
  const siblingReads: string[] = [];
  let terminal = { sessionName: seatName, sessionId: "$1", server: { pid: "4242", start: "1760000000" } };
  const tmux = {
    probeSession: async () => stopped && options.paneAfterStop === "gone" ? { state: "absent" as const }
      : stopped && options.paneAfterStop === "unreachable" ? { state: "transport_unavailable" as const, cause: "error connecting to /tmp/tmux-501/default (No such file or directory)" }
      : { state: "present" as const },
    paneTerminal: async () => options.terminalUnreadable ? null : terminal,
    listPanes: async (session: string) => {
      if (stopped) paneChecked = true;
      if (stopped && options.paneAfterStop === "unreadable") throw new Error("injected list-panes failure");
      if (stopped && (options.paneAfterStop === "gone" || options.paneAfterStop === "unreachable")) return [];
      return session === seatName ? [{ id: "%1", index: 0, cwd: "/work", width: 80, height: 24, active: true }] : [];
    },
    getPanePid: async (target: string) => (target === "%2" && siblingReads.push("panePid %2"), panePidFails) ? (() => { throw new Error("injected display-message failure"); })() : target === "%2" ? (options.sibling ? 500 : null) : (shape === "shell_backed" ? 100 : rows.find((row) => row.ppid === 1 && row.executableName === "claude" && row.pid !== 600)?.pid ?? null),
    getPaneCommand: async () => paneCommand,
    getDefaultShell: async () => "/bin/bash",
    getSessionEnv: async () => undefined,
    // Every signal of the stop: the guard resolves the seat's pane (%1), the restart's check runs there, then the kill.
    signalPaneRuntime: async (_target: string, pid: number, signal: string, still: (pane: string) => Promise<boolean>, attempt?: () => void): Promise<TmuxResult> => {
      if (signal === "TERM") await options.onSignal?.();
      if (signal === "KILL" && options.exitsBeforeKill) {
        rows = [{ ...shellRow(900, 900), command: "sshd" }, ...rows.filter((row) => row.pid !== pid && row.pid !== 900)];
        if (shape === "shell_backed") paneCommand = "bash"; else if (pid === 100) dead = true;
      }
      if (options.guardRefusesEarly === signal) {
        calls.push(`guard-refused ${pid} ${signal}`);
        return { ok: false, code: "guard_target_unknown", message: "Managed pane identity unavailable or changed; no input written." } as TmuxResult;
      }
      if (!await still("%1")) { calls.push(`refused ${pid} ${signal}`); return { ok: false, code: "process_changed", message: `pid ${pid} is no longer the agent observed in pane %1; nothing was signalled.` } as TmuxResult; }
      attempt?.();
      if (signal === "KILL" && options.killFails) {
        calls.push(`signal-failed ${pid} ${signal}`);
        if (options.killFails === "exitsInWindow") exitOnSleep = claudePids();
        return { ok: false, code: "unknown", message: "injected kill failure" } as TmuxResult;
      }
      if (signal === "TERM" && options.termFails) {
        // The check held; the kill command fails, while the process may have got the signal (or had already exited).
        calls.push(`signal-failed ${pid} ${signal}`);
        stopped = true;
        if (options.termFails === "unreadable") tableUnreadable = true;
        else if (options.termFails === "exitsInWindow") exitOnSleep = claudePids();
        else if (options.termFails === "whole") { /* it didn't reach Claude: the chain runs on */ }
        else if (options.termFails === "zombie" || options.termFails === "zombieMix") {
          // Exited but not yet reaped: the same pids and start times, in state Z; the pane is still there (held).
          const zombies = options.termFails === "zombie" ? claudePids() : [pid];
          rows = rows.map((row) => zombies.includes(row.pid) ? { ...row, state: "Z" } : row);
        }
        else {
          const chainPids = options.termFails === "gone" ? claudePids() : [pid];
          rows = [{ ...shellRow(900, 900), command: "sshd" }, ...rows.filter((row) => !chainPids.includes(row.pid) && row.pid !== 900)];
          if (shape === "shell_backed") paneCommand = "bash"; else if (chainPids.includes(100)) dead = true;
        }
        return { ok: false, code: "unknown", message: "injected kill failure" } as TmuxResult;
      }
      calls.push(`signal ${pid} ${signal}`);
      stopped = true;
      // A shim's Claude (101) that ignores signals, or a Claude that ignores them all.
      if (options.ignoresSignals || (options.shimChildSurvives && pid === 101)) return { ok: true };
      rows = rows.filter((row) => row.pid !== pid);
      if (shape === "shell_backed") { if (!options.shellNotBack) paneCommand = "bash"; }
      else if (pid === 100) dead = true; // the pane's own process: held by remain-on-exit, the pane is dead
      // Another process (sshd) keeps the table from reading empty.
      if (!rows.some((row) => row.pid === 900)) rows = [{ ...shellRow(900, 900), command: "sshd" }, ...rows];
      return { ok: true };
    },
    isPaneDead: async () => dead,
    setRemainOnExit: async (_pane: string, on: boolean): Promise<TmuxResult> => {
      calls.push(`remain-on-exit ${on ? "on" : "off"}`);
      if (options.holdFails) return { ok: false, code: "unknown", message: "injected hold failure" } as TmuxResult;
      remainOnExit = on ? "on" : "off"; return { ok: true };
    },
    getPaneLocalOption: async () => remainOnExit,
    restorePaneOption: async (_pane: string, _option: string, value: string | null): Promise<TmuxResult> => {
      calls.push(`restore remain-on-exit ${value}`); remainOnExit = value; return { ok: true };
    },
    respawnPane: async (_pane: string, command?: string, respawnOpts?: Record<string, unknown>): Promise<TmuxResult> => {
      await options.onDispatch?.();
      calls.push(`respawn ${command}`);
      respawns.push(respawnOpts ?? {});
      runningAtDispatch.push(claudePids());
      if (options.respawnFails) return { ok: false, code: "unknown", message: "injected respawn failure" } as TmuxResult;
      relaunch();
      return { ok: true };
    },
  } as unknown as TmuxAdapter;
  if (options.guarded) tmux.deliveryGuard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));

  const claude = {
    runtime: "claude-code",
    restartRoleMcp: (binding: NodeBinding) => options.roleMcp?.(binding.nodeId, "claude-code", binding.roleMcpEntries) ?? { args: [], warnings: [] },
    async restartSelections(): Promise<OwnedSettingSelection> {
      calls.push("restartSelections");
      return options.selection ?? { hookBridge: { on: false } };
    },
    async buildRestartCommand(binding: NodeBinding, opts: { resumeToken: string; executable: string; args: readonly string[]; liveArgs?: readonly string[]; configDir: string | null | undefined }) {
      if (options.buildThrows) throw new Error("injected build failure");
      if (options.changesBeforeStop === "process") {
        const verifiedPid = shape === "shell_backed" ? 200 : 100;
        rows = rows.map((row) => row.pid === verifiedPid ? { ...row, startedAt: LATER } : row);
      }
      if (options.changesBeforeStop === "terminal") terminal = { ...terminal, sessionId: "$7" };
      builds.push({ ...opts, ...(binding.cwd !== "/work" ? { cwd: binding.cwd } : {}), ...(binding.claudeMcp ? { claudeMcp: binding.claudeMcp } : {}),
        ...(binding.claudeSideload === false ? { claudeSideload: false as const } : {}) });
      launchGenerations.push(["build", binding.launchGeneration]);
      return { ok: true as const, command: `exec ${opts.executable} ${opts.args.join(" ")} --resume ${opts.resumeToken}`, core: "core", posix: true, warnings: [],
        ...(options.statusLineDecision === undefined ? {} : { statusLineDecision: options.statusLineDecision }),
        ...(options.claudeDenyInsteadOfPrompting === undefined ? {} : { claudeDenyInsteadOfPrompting: options.claudeDenyInsteadOfPrompting }),
        ...(options.claudeNotesFolder === undefined ? {} : { claudeNotesFolder: options.claudeNotesFolder }),
        ...(options.appliedLaunch ? { appliedLaunch: options.appliedLaunch } : {}) };
    },
    async sendRestartCommand(binding: NodeBinding, built: { command: string }): Promise<HarnessLaunchResult> {
      await options.onDispatch?.();
      calls.push(`send ${built.command}`);
      launchGenerations.push(["send", binding.launchGeneration]);
      runningAtDispatch.push(claudePids());
      const result = options.launch ?? { ok: true };
      if (result.ok) relaunch();
      return result;
    },
    async verifyRestartInPane(binding: NodeBinding): Promise<HarnessLaunchResult> {
      calls.push("verifyRestartInPane");
      launchGenerations.push(["verify", binding.launchGeneration]);
      return options.launch ?? { ok: true };
    },
  };

  let versionReads = 0;
  let replacementSwapped = false;
  let sharedBeforeReuse: NativeProcessRow[] | undefined;
  if (options.defaultLister) {
    processTable.shared = () => sharedBeforeReuse ?? rows;
    processTable.now = () => rows;
  }
  const versionAsks: Array<{ executable: string; env: boolean; cwd: string | null }> = [];
  const realTarget = (path: string | null) => { const target = path ? launcherTarget(path) : null; return target ? { target, customScript: isCustomLauncherScript(target) } : null; };
  const launcherInputs: Array<{ typed?: string | null; lookedUpBy?: string }> = [];
  const io: Partial<ClaudeRestartIo> = {
    readProcess: async (pid) => ({ cwd: pid === 100 && shape === "shell_backed" ? options.cwd?.shell ?? "/work" : options.cwd?.claude ?? "/work", exe: options.runningFile ?? CLAUDE, env: {} }),
    readConfigDir: async (pid) => (siblingReads.push(`configDir ${pid}`), pid === 600 ? "/home/u/.claude-seat" : undefined),
    captureLaunch: async () => ({ args: [...runningOptions], configDir: options.noConfigDir ? null : "/home/u/.claude-seat", warnings: [], dropped: [],
      ...(options.openrigMcpOptOut ? { openrigMcpOptOut: true as const } : {}) }),
    resolveLauncher: async (input) => {
      launcherInputs.push(input);
      if (options.realLauncher) {
        const found = resolveClaudeLauncher({ argv: input.argv, env: options.processPath ? { PATH: options.processPath } : null, cwd: null,
          executablePath: input.executablePath, typed: input.typed, lookedUpBy: input.lookedUpBy });
        return reconstructedLauncher(found, realTarget(found.launcher ?? found.file));
      }
      return { launcher: CLAUDE, retained: false, target: CLAUDE, detail: "reconstructed from the running Claude", ...options.launcher };
    },
    launcherTarget: (launcher) => (options.realLauncher ? realTarget(launcher)
      : options.launcherNow && launcher in options.launcherNow ? options.launcherNow[launcher]! : { target: launcher, customScript: false }),
    readVersion: async (executable, env, cwd) => (versionReads++, (options.replacementChangedDuringRead && relaunched && executable === CLAUDE ? replacementSwapped = true : false), versionAsks.push({ executable, env: !!env, cwd: cwd ?? null }), options.versionUnreadable ? null
      : env && options.versionsInSeatEnv && executable in options.versionsInSeatEnv ? options.versionsInSeatEnv[executable]!
      : options.versions && executable in options.versions ? options.versions[executable]! : "2.1.300"),
    readEnvironment: async (pid) => {
      if (options.replacementPidReusedAtEnvRead && pid === 300) {
        sharedBeforeReuse ??= rows;
        rows = rows.map((row) => row.pid === 300 ? { ...row, startedAt: "Mon Jan  1 00:00:00 2120" } : row);
      }
      return options.seatEnv === null ? null : options.seatEnv ?? {};
    },
    statFile: (path) => options.targetCtimeMs === null ? null
      : { ctimeMs: options.targetCtimeMs ?? Date.parse(LSTART) - 60_000, ino: replacementSwapped && path === CLAUDE ? 9
        : (options.targetReplacedAtLaunch && relaunched) || (options.targetReplacedDuringRunRead && versionReads >= 2) ? 8 : 7, size: 100 },
    authReference: () => ({ label: authLabel, kind: "subscription_token", tokenFile: authFile }),
  };

  const service = new SeatLifecycleService({
    db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux,
    runtimeAdapters: { "claude-code": claude as never },
    ...(options.defaultLister ? {} : { listProcesses: () => {
      if (pid300Swapped && options.pid300After) {
        const after = options.pid300After;
        if ("executablePath" in after) {
          rows = rows.map((row) => row.pid === 300 ? { ...row, executablePath: after.executablePath, ...(after.startedAt === "other" ? { startedAt: "Mon Jan  1 00:00:00 2120" } : {}) } : row);
        } else if (pid300Reads++ === 0) {
          osPaths.set(300, after.osPath);
          rows = rows.map((row) => { if (row.pid !== 300) return row; const { executablePath: _path, ...pathless } = row; return pathless; });
        } else if (after.startedAt === "changesAfterPathRead") {
          rows = rows.map((row) => row.pid === 300 ? { ...row, startedAt: "Mon Jan  1 00:00:00 2120" } : row);
        }
      }
      return tableUnreadable ? [] : ((options.unreadableAfterStop || (options.unreadableUntilPaneCheck && !paneChecked)) && stopped && !relaunched ? [] : rows);
    } }),
    activityOracle: { declareOccupantSwap: () => {}, getSeatState: () => null },
    claudeRestartIo: io,
    inPlaceRestartTiming: { pollMs: 1, timeoutMs: 2, sleep },
    inPlaceRestartDaemonStartedAt: new Date("2000-01-01T00:00:00Z"),
    hookBridge: { retireArm: (nodeId: string) => { calls.push(`retireArm ${nodeId}`); } },
  });
  const events = () => (db.prepare("SELECT type, payload FROM events WHERE type LIKE 'seat.restart_in_place%' ORDER BY seq").all() as Array<{ type: string; payload: string }>)
    .map((row) => ({ type: row.type, ...JSON.parse(row.payload) }));
  const resumeRow = () => db.prepare("SELECT resume_token, resume_launch_token, resume_launch_process, resume_rotated_from, resume_rotated_process FROM sessions WHERE id = ?")
    .get(session.id) as Record<string, string | null>;
  const sessionRows = () => (db.prepare("SELECT id FROM sessions WHERE node_id = ?").all(node.id) as Array<{ id: string }>).map((row) => row.id);
  const stored = () => (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(session.id) as { resume_token: string | null }).resume_token;
  const launchRecord = () => sessionRegistry.claudeLaunch(session.id);
  return { db, eventBus, service, rig, node, session, sessionRegistry, calls, builds, respawns, launchGenerations, events, sessionRows, stored, top, resumeRow, runningAtDispatch, launchRecord, launcherInputs,
    setAuth: (label: string) => { authLabel = label; }, setAuthFile: (file: string) => { authFile = file; },
    setRows: (next: NativeProcessRow[]) => { rows = next; }, get rows() { return rows; },
    failPanePid: () => { panePidFails = true; }, versionAsks, siblingReads };
}

/** Plan, then run with the plan's fingerprint, as the CLI does. */
async function planThenRun(w: ReturnType<typeof world>, extra: { restartAnyway?: boolean } = {}) {
  const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
  expect(plan).toMatchObject({ ok: true, runtime: "claude-code" });
  return w.service.restartInPlace({ seatRef: SEAT, reason: "pick up the new Claude", fingerprint: plan.fingerprint, ...extra }) as Promise<Record<string, any>>;
}

const effects = (calls: string[]) => calls.filter((call) => call !== "restartSelections" && !call.startsWith("retireArm "));

describe("rig seat restart --keep-conversation, Claude: the plan", () => {
  it.each([true, false, null])("records only the dispatched restart's prompt choice (%s), preserving the current mode", async value => {
    const w = world({ claudeDenyInsteadOfPrompting: value });
    const store = new AppliedLaunchObservationStore(w.db);
    const generation = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
    const prior = { ...observeClaudePermission("--permission-mode auto"), claudeDenyInsteadOfPrompting: false };
    expect(store.recordGeneration(generation, prior)).toBe(true);
    await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(store.readCurrent(w.node.id)?.claudeDenyInsteadOfPrompting).toBe(false);
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    expect(store.readCurrent(w.node.id)).toMatchObject({ value: "auto", claudeDenyInsteadOfPrompting: value });
  });
  it.each(["restarted", "attention", "not-sent"].flatMap(result => ["/new-own", null].map(folder => ({ result, folder }))))(
    "records only the dispatched replacement's notes folder ($result, $folder)", async ({ result, folder }) => {
      const w = world({ claudeNotesFolder: folder,
        ...(result === "attention" ? { launch: { ok: false, error: "waiting", recovery: "attention_required" } as HarnessLaunchResult } : {}),
        ...(result === "not-sent" ? { changesBeforeStop: "process" as const } : {}) });
      const store = new AppliedLaunchObservationStore(w.db);
      const generation = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
      store.recordGeneration(generation, { ...observeClaudePermission("--permission-mode auto"), claudeNotesFolder: "/old-own" });
      await w.service.restartInPlace({ seatRef: SEAT, plan: true });
      expect(store.readCurrent(w.node.id)?.claudeNotesFolder).toBe("/old-own");
      await planThenRun(w);
      expect(store.readCurrent(w.node.id)?.claudeNotesFolder).toBe(result === "not-sent" ? "/old-own" : folder ?? undefined);
      expect(store.readCurrent(w.node.id)?.value).toBe("auto");
    });

  it.each([false, true])("replaces the status line decision only when the restart launches (custom=%s)", async custom => {
    const decision = { decision: "kept_custom", layer: "local", collectorAdded: false } as const;
    const w = world({ statusLineDecision: custom ? decision : null });
    const store = new AppliedLaunchObservationStore(w.db);
    const generation = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
    const prior = { ...observeClaudePermission("--permission-mode auto"), claudeAutoMode: null,
      statusLineDecision: { ...decision, layer: "user" as const } };
    expect(store.recordGeneration(generation, prior)).toBe(true);
    await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(store.readCurrent(w.node.id)?.statusLineDecision).toEqual(prior.statusLineDecision);
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    expect(store.readCurrent(w.node.id)).toMatchObject({ value: "auto", claudeAutoMode: null });
    expect(store.readCurrent(w.node.id)?.statusLineDecision).toEqual(custom ? decision : undefined);
  });

  it.each(["restarted", "attention", "not-sent"])("records fallback permissions only for a dispatched replacement (%s)", async result => {
    const fallback = { ...observeClaudePermission("--permission-mode acceptEdits"), claudeAutoMode: null };
    const w = world({ appliedLaunch: fallback,
      ...(result === "attention" ? { launch: { ok: false, error: "waiting", recovery: "attention_required" } as HarnessLaunchResult } : {}),
      ...(result === "not-sent" ? { changesBeforeStop: "process" as const } : {}) });
    const store = new AppliedLaunchObservationStore(w.db);
    const generation = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
    store.recordGeneration(generation, observeClaudePermission("--permission-mode auto"));
    await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(store.readCurrent(w.node.id)?.value).toBe("auto");
    await planThenRun(w);
    expect(store.readCurrent(w.node.id)?.value).toBe(result === "not-sent" ? "auto" : "acceptEdits");
  });

  // The builder records a captured list as OpenRig's own only when it matches what the last launch sent.
  it("gives the builder the denied MCP names the current record says were sent", async () => {
    const w = world();
    const generation = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
    new AppliedLaunchObservationStore(w.db).recordGeneration(generation,
      { ...observeClaudePermission("--permission-mode auto"), claudeDeniedMcpServers: ["claude-in-chrome", "serena"] });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    expect(w.builds).toEqual([expect.objectContaining({ appliedDeniedMcpServers: ["claude-in-chrome", "serena"] })]);
  });

  it("gives the builder no record while the current occupant's generation is unknown", async () => {
    const w = world();
    const previous = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
    new AppliedLaunchObservationStore(w.db).recordGeneration(previous,
      { ...observeClaudePermission("--permission-mode auto"), claudeDeniedMcpServers: ["github"] });
    // The current occupant registers, and writing its tenure fails.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(w.sessionRegistry, "mintOccupantTenure").mockImplementationOnce(() => { throw new Error("ledger write failed"); });
    const current = w.sessionRegistry.registerSession(w.node.id, SEAT);
    w.sessionRegistry.updateStatus(current.id, "running");
    w.sessionRegistry.updateResumeToken(current.id, "claude_id", TOKEN, "scrape");
    expect(w.sessionRegistry.isOccupantGenerationUnknown(w.node.id)).toBe(true);
    const result = await planThenRun(w);
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: "restarted" });
    expect(w.builds[0]!.appliedDeniedMcpServers).toBeUndefined();
  });

  it("creates no observation when the restart launches without a prior record", async () => {
    const decision = { decision: "kept_custom", layer: "local", collectorAdded: false } as const;
    const w = world({ statusLineDecision: decision });
    const store = new AppliedLaunchObservationStore(w.db);
    expect(store.readCurrent(w.node.id)).toBeNull();
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    expect(store.readCurrent(w.node.id)).toBeNull();
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations").get()).toEqual({ n: 0 });
  });

  it.each([true, false])("records a known prompt choice without a prior observation and avoids another restart (%s)", async value => {
    const w = world({ launchRecord: {}, claudeDenyInsteadOfPrompting: value });
    w.db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting = ? WHERE id = ?").run(Number(value), w.node.id);
    const store = new AppliedLaunchObservationStore(w.db);
    expect(store.readCurrent(w.node.id)).toBeNull();
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    const recorded = store.readCurrent(w.node.id);
    expect(recorded).toMatchObject({ generationUuid: w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid,
      runtime: "claude-code", axis: "permission", state: "unknown", value: null, claudeDenyInsteadOfPrompting: value });
    expect(recorded).not.toHaveProperty("claudeAutoMode");
    expect(recorded).not.toHaveProperty("approvalPolicy");
    expect(await planThenRun(w)).toMatchObject({ outcome: "nothing_to_change", change: { applies: false, unknown: [], reasons: [] } });
  });

  it("does not recreate an invalidated observation after a successful restart with a known prompt choice", async () => {
    const w = world({ launchRecord: {}, claudeDenyInsteadOfPrompting: true });
    w.db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting = 1 WHERE id = ?").run(w.node.id);
    const store = new AppliedLaunchObservationStore(w.db);
    const generation = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
    expect(store.invalidateGeneration(generation)).toBe(true);
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    expect(store.readCurrent(w.node.id)).toBeNull();
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations").get()).toEqual({ n: 0 });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ change: { applies: true,
      unknown: [expect.stringContaining("last launch's denyInsteadOfPrompting")] } });
  });

  it("has no effects: nothing signalled, built, journalled or recorded", async () => {
    const w = world();
    const before = w.db.prepare("SELECT * FROM sessions").all();
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({
      ok: true, runtime: "claude-code", planOnly: true, paneShape: "shell_backed",
      conversation: { requested: TOKEN, proof: "argv" }, process: { pid: 200, executable: CLAUDE },
      versions: { runningBefore: { value: null }, target: { executable: CLAUDE, value: "2.1.300" } },
      launch: { cwd: "/work", model: "opus", permissionMode: "auto", options: ["--model", "--permission-mode"],
        configDir: { value: "/home/u/.claude-seat" }, auth: { reference: "team-sub", kind: "subscription_token" } },
      change: { applies: true, unknown: [expect.stringContaining("no version was recorded at its launch")] },
    });
    expect(plan.fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(effects(w.calls)).toEqual([]);
    expect(w.builds).toEqual([]);
    expect(w.events()).toEqual([]);
    expect(w.db.prepare("SELECT * FROM sessions").all()).toEqual(before);
  });

  it("carries the current seat MCP choice and captured OpenRig ownership into the restart launch", async () => {
    const w = world({ openrigMcpOptOut: true });
    new RigRepository(w.db).setNodeClaudeMcp(w.node.id, "none");
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    expect(w.builds[0]).toMatchObject({ mcpEnv: { OPENRIG_CLAUDE_MCP_OPTOUT: "1" }, claudeMcp: "none" });
  });

  it("names a saved model that differs from the running one, and doesn't apply it", async () => {
    const w = world({ savedModel: "sonnet" });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted", launch: { model: "opus", modelSource: "captured",
      modelNote: "The running --model opus is kept; the saved model sonnet isn't applied." } });
    expect(result.savedNotApplied).toContainEqual("The running --model opus is kept; the saved model sonnet isn't applied.");
    expect(w.builds[0]!.args).toEqual(["--model", "opus", "--permission-mode", "auto"]);
  });

  it("carries the saved model when the running launch had no --model, and says so", async () => {
    const w = world({ savedModel: "sonnet", runningOptions: ["--permission-mode", "auto"] });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted", launch: { model: "sonnet", modelSource: "saved",
      modelNote: "Carries the saved model sonnet (the running launch had no --model).", options: ["--permission-mode", "--model"] } });
    expect(result.savedNotApplied.join(" ")).not.toMatch(/saved model/);
    expect(w.builds[0]!.args).toEqual(["--permission-mode", "auto", "--model", "sonnet"]);
  });

  it("sends no --model when the running launch had none and none is saved, and doesn't call that kept", async () => {
    const w = world({ runningOptions: ["--permission-mode", "auto"] });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted", launch: { model: null, modelSource: "none",
      modelNote: "No --model is carried: no model is saved, so Claude's own resume choice applies." } });
    expect(w.builds[0]!.args).toEqual(["--permission-mode", "auto"]);
    expect(JSON.stringify(result)).not.toMatch(/no --model flag/);
  });

  // A restart reads the saved model under the seat's lifecycle lease and holds the lease until its command has been sent;
  // setModel waits for it. So a set or clear asked during a restart is saved after the restart's command went out, and
  // the restart launches with the model it read. Each setModel comes from the test body, outside the restart's own lease,
  // as a separate request does.
  for (const shape of ["shell_backed", "direct_native"] as const) {
    /** A guarded restart paused at the stop's TERM or at its dispatch, and a setModel asked while it's paused. */
    const changedDuring = async (at: "stop" | "dispatch", model: string | null, options: WorldOptions) => {
      let reached!: () => void;
      const paused = new Promise<void>((resolve) => { reached = resolve; });
      let go!: () => void;
      const resume = new Promise<void>((resolve) => { go = resolve; });
      const pause = async () => { reached(); await resume; };
      const w = world({ shape, guarded: true, ...options, ...(at === "stop" ? { onSignal: pause } : { onDispatch: pause }) });
      const restart = planThenRun(w);
      const ended = { result: undefined as unknown };
      await Promise.race([paused, restart.then((result) => { ended.result = result; })]);
      if (ended.result !== undefined) throw new Error(`the restart ended before it paused: ${JSON.stringify(ended.result).slice(0, 400)}`);
      const done = { at: -1 };
      const set = w.service.setModel({ nodeId: w.node.id, model, reason: "changed during the restart" })
        .then((saved) => { done.at = w.calls.length; return saved; });
      await new Promise((resolve) => setImmediate(resolve));   // a setModel that didn't wait has completed by now
      const doneWhilePaused = done.at >= 0;
      go();
      const result = await restart;
      const saved = await set;
      const isLaunch = (call: string) => call.startsWith("send ") || call.startsWith("respawn ");
      return { result, saved, doneWhilePaused, launched: w.calls.filter(isLaunch), savedAfterLaunch: done.at > w.calls.findIndex(isLaunch) };
    };

    it(`${shape}: a model set while the restart stops the old Claude is saved after the restart's command went out`, async () => {
      const r = await changedDuring("stop", "haiku", { runningOptions: ["--permission-mode", "auto"] });
      expect({ doneWhilePaused: r.doneWhilePaused, savedAfterLaunch: r.savedAfterLaunch }).toEqual({ doneWhilePaused: false, savedAfterLaunch: true });
      expect(r.launched).toHaveLength(1);
      expect(r.launched[0]).not.toMatch(/--model/);
      expect(r.result).toMatchObject({ outcome: "restarted", launch: { model: null, modelSource: "none" } });
      expect(r.saved).toMatchObject({ ok: true, from: null, to: "haiku", changed: true });
    });

    it(`${shape}: a model cleared while the restart's command is on its way to the pane isn't done before the pane has it`, async () => {
      const r = await changedDuring("dispatch", null, { savedModel: "sonnet", runningOptions: ["--permission-mode", "auto"] });
      // Done before the pane had the command, the clear would have to be in it. It waits for the restart instead.
      expect({ doneWhilePaused: r.doneWhilePaused, launched: r.launched }).toEqual({ doneWhilePaused: false, launched: [expect.stringMatching(/--model sonnet/)] });
      expect(r.savedAfterLaunch).toBe(true);
      expect(r.result).toMatchObject({ outcome: "restarted", launch: { model: "sonnet", modelSource: "saved" } });
      expect(r.saved).toMatchObject({ ok: true, from: "sonnet", to: null, changed: true });
    });
  }

  it("carrying the saved model isn't a reason to restart on its own", async () => {
    const w = world({ launchRecord: {}, savedModel: "sonnet", runningOptions: ["--permission-mode", "auto"] });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ ok: true, outcome: "nothing_to_change", change: { applies: false, reasons: [], unknown: [] },
      launch: { model: "sonnet", modelSource: "saved" } });
    expect(effects(w.calls)).toEqual([]);
    expect(w.builds).toEqual([]);
  });

  it("names a saved permission selection that differs from the launch-time mode, and doesn't apply it", async () => {
    // The seat's saved selection is its rig's default posture, which launches in acceptEdits; the running Claude is on auto.
    const plan = await world().service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan.savedNotApplied).toEqual(["The saved permission selection (acceptEdits) isn't applied; restart uses the launch-time arguments: permission flags apply again; with none, Claude's own resume decides the mode. The saved mode applies on the next managed launch, including a restore that resumes this conversation. A fresh launch starts a new conversation; preview it without changes: rig seat launch <seat> --fresh --plan."]);
    const same = await world({ runningOptions: ["--model", "opus", "--permission-mode", "acceptEdits"] }).service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(same).toMatchObject({ savedNotApplied: [] });
  });

  it.each([
    { rig: "full_bypass", member: null, mode: "bypassPermissions" },
    { rig: "floor", member: "full_bypass", mode: "bypassPermissions" },
    { rig: "full_bypass", member: "floor", mode: "acceptEdits" },
    { rig: "full_bypass", member: "auto", mode: "auto" },
  ] as const)("uses policy posture for the next-launch comparison: $rig rig, $member member", async ({ rig, member, mode }) => {
    const flag = mode === "bypassPermissions" ? ["--dangerously-skip-permissions"] : ["--permission-mode", mode];
    const w = world({ runningOptions: ["--model", "opus", ...flag] });
    const repo = new RigRepository(w.db);
    const refs = { full_bypass: "builtin:yolo", floor: "builtin:locked", auto: "builtin:auto" };
    repo.setRigPermissionPolicy(w.rig.id, refs[rig]);
    repo.setRigPolicyProvenance(w.rig.id, { origin: "builtin", resolvedTarget: null, declaringDir: null, launchPosture: rig });
    if (member) {
      repo.setNodePermissionPolicy(w.node.id, refs[member]);
      repo.setNodePolicyProvenance(w.node.id, { origin: "builtin", resolvedTarget: null, declaringDir: null, launchPosture: member });
    }
    const permissions = new NativePermissionStore(w.db);
    expect(permissions.read(w.node.id)).toBeNull();
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: true, savedNotApplied: [], launch: { permissionMode: expect.stringContaining(mode) } });
    expect(effects(w.calls)).toEqual([]);
    // An actual seat choice still takes precedence over the policy at the next managed launch.
    permissions.write(w.node.id, { runtime: "claude-code", mode: "plan" }, "test", "explicit seat choice");
    const explicit = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(explicit.savedNotApplied).toContainEqual(expect.stringContaining("saved permission selection (plan)"));
  });

  it.each(["getNodePolicyProvenance", "getRigPolicyProvenance"] as const)("reports an unreadable saved permission selection (%s) without changing the restart", async method => {
    const w = world();
    const before = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    const fault = vi.spyOn(RigRepository.prototype, method).mockImplementation(() => { throw new Error("injected policy read failure"); });
    try {
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
      expect(plan).toMatchObject({ ok: true, fingerprint: before.fingerprint, change: before.change, launch: before.launch });
      expect(plan.couldNotSee).toEqual([
        "the saved permission selection for the next managed launch (it could not be resolved)", ...before.couldNotSee]);
      expect(plan.savedNotApplied).toEqual([]);
      expect(effects(w.calls)).toEqual([]);
      expect(await planThenRun(w)).toMatchObject({ ok: true, outcome: "restarted" });
      expect(w.builds[0]!.args).toEqual(["--model", "opus", "--permission-mode", "auto"]);
    } finally { fault.mockRestore(); }
  });

  it.each(["getNodePolicyProvenance", "getRigPolicyProvenance"] as const)("keeps an explicit saved mode known without reading unused policy (%s)", async method => {
    const w = world();
    new NativePermissionStore(w.db).write(w.node.id, { runtime: "claude-code", mode: "plan" }, "test", "explicit seat choice");
    const fault = vi.spyOn(RigRepository.prototype, method).mockImplementation(() => { throw new Error("injected unused policy read failure"); });
    try {
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
      expect(plan.savedNotApplied).toContainEqual(expect.stringContaining("saved permission selection (plan)"));
      expect(plan.couldNotSee).not.toContainEqual(expect.stringContaining("saved permission selection"));
      expect(await planThenRun(w)).toMatchObject({ ok: true, outcome: "restarted" });
      expect(w.builds[0]!.args).toEqual(["--model", "opus", "--permission-mode", "auto"]);
      const same = world({ runningOptions: ["--model", "opus", "--permission-mode", "plan"] });
      new NativePermissionStore(same.db).write(same.node.id, { runtime: "claude-code", mode: "plan" }, "test", "explicit matching choice");
      const matching = await same.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
      expect(matching.savedNotApplied).toEqual([]);
      expect(matching.couldNotSee).not.toContainEqual(expect.stringContaining("saved permission selection"));
      expect(fault).not.toHaveBeenCalled();
    } finally { fault.mockRestore(); }
  });

  it("names what it couldn't read", async () => {
    const plan = await world({ versionUnreadable: true, targetCtimeMs: null }).service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan.couldNotSee).toEqual([`the target's version (${CLAUDE} --version)`, `the target file's change time (${CLAUDE})`, "the seat's activity (no evidence)"]);
  });

  it("names each other Claude seat, not restarted, with whether it shares the config dir and auth reference", async () => {
    const plan = await world({ sibling: true }).service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan.siblings).toEqual([{ logicalId: "dev.other", sessionName: "dev-other@r", configDir: "same", auth: "same",
      effect: "Not restarted; its process, pane and conversation are untouched. It shares the config dir /home/u/.claude-seat, which this restart doesn't change." }]);
  });

  // PR #4488, the maintainer's question on plan time: a fleet plan hands each seat's plan the same sibling reads, so each
  // other Claude seat is read once per fleet plan, not once per planned seat. A plan without them reads as before.
  it("a plan given a fleet plan's sibling reads reports the same siblings and reads each one once", async () => {
    for (const noConfigDir of [false, true]) {
      const w = world({ sibling: true, noConfigDir });
      const alone = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
      expect(alone.siblings[0].configDir).toBe(noConfigDir ? "different" : "same");
      expect(w.siblingReads.splice(0)).toEqual(["panePid %2", "configDir 600"]);
      const reads = { panePid: new Map(), configDir: new Map() };
      const first = await w.service.restartInPlace({ seatRef: SEAT, plan: true, siblingReads: reads } as never) as Record<string, any>;
      const second = await w.service.restartInPlace({ seatRef: SEAT, plan: true, siblingReads: reads } as never) as Record<string, any>;
      expect(first.siblings).toEqual(alone.siblings);
      expect(second.siblings).toEqual(alone.siblings);
      expect(first.fingerprint).toBe(alone.fingerprint);
      expect(w.siblingReads).toEqual(["panePid %2", "configDir 600"]);
    }
  });

  it("never prints settings values: options are shown by name", async () => {
    const secret = JSON.stringify({ env: { API_TOKEN: "sk-private" } });
    const w = world({ runningOptions: ["--settings", secret, "--model", "opus"] });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(JSON.stringify(plan)).not.toContain("sk-private");
    expect(plan).toMatchObject({ launch: { options: ["--settings", "--model"] } });
  });
});

describe("rig seat restart --keep-conversation, Claude: plan and fingerprint", () => {
  it("a request without a fingerprint gets the plan back and stops nothing", async () => {
    const w = world();
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: false, code: "plan_required", plan: { runtime: "claude-code", fingerprint: expect.any(String) } });
    expect(effects(w.calls)).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it("the plan_required guidance names a restart the CLI accepts: --reason as well as --keep-conversation (#4632)", async () => {
    const w = world();
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: false, code: "plan_required",
      guidance: "rig seat restart <seat> --keep-conversation --reason <text> shows this plan and passes its fingerprint." });
  });

  it("a seat that changed since its plan was shown (another target file) is refused with the plan now", async () => {
    const w = world();
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    const changed = world({ launcher: { target: "/opt/claude/2.1.301/claude" } });
    // The same seat, same process: only the installation's target moved.
    const result = await changed.service.restartInPlace({ seatRef: SEAT, reason: "x", fingerprint: plan.fingerprint });
    expect(result).toMatchObject({ ok: false, code: "plan_changed", plan: { launcher: { target: "/opt/claude/2.1.301/claude" } } });
    expect(effects(changed.calls)).toEqual([]);
    expect(changed.events()).toEqual([]);
  });

  it("an auth reference changed since the plan (a provider switch) is refused with the plan now", async () => {
    const w = world();
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    w.setAuth("another-sub");
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x", fingerprint: plan.fingerprint }))
      .toMatchObject({ ok: false, code: "plan_changed", plan: { launch: { auth: { reference: "another-sub" } } } });
    expect(effects(w.calls)).toEqual([]);
  });

  it("a credential file changed since the plan under the same label is refused with the plan now", async () => {
    const w = world();
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    w.setAuthFile("/home/u/.tokens/other-file");
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x", fingerprint: plan.fingerprint }))
      .toMatchObject({ ok: false, code: "plan_changed" });
    expect(effects(w.calls)).toEqual([]);
  });

  it("a running process replaced since the plan is refused (another pid)", async () => {
    const w = world();
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    w.setRows([shellRow(100, 250), claudeRow(250, 100, ["--resume", TOKEN, "--model", "opus", "--permission-mode", "auto"], LATER)]);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x", fingerprint: plan.fingerprint })).toMatchObject({ ok: false, code: "plan_changed" });
    expect(effects(w.calls)).toEqual([]);
  });
});

describe("rig seat restart --keep-conversation, Claude: MCP plan", () => {
  const declaration = (command: string) => compileRoleMcp({ text: JSON.stringify({ mcpServers: { docs: { type: "stdio", command } } }),
    resourceId: "role:builder", runtime: "claude-code" });

  it.each(["shell_backed", "direct_native"] as const)("refuses an oversized role declaration before stopping %s Claude", async shape => {
    const current = declaration("synthetic-private-value".repeat(8192));
    const w = world({ shape, roleMcp: () => current });
    const result = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(result).toMatchObject({ ok: false, code: "relaunch_unavailable", message: expect.stringContaining("launch budget") });
    expect(JSON.stringify(result)).not.toContain("synthetic-private-value");
    expect(effects(w.calls)).toEqual([]);
    expect(w.builds).toEqual([]);
  });

  it("rejects a declaration that grows beyond the budget after approval, including restart-anyway", async () => {
    let current = declaration("preview-server");
    const w = world({ managedCwd: "/work", roleMcp: () => current });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok || !("fingerprint" in plan)) return;
    current = declaration("x".repeat(131072));
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "apply MCP", fingerprint: plan.fingerprint, restartAnyway: true }))
      .toMatchObject({ ok: false, code: "relaunch_unavailable" });
    expect(effects(w.calls)).toEqual([]);
    expect(w.builds).toEqual([]);
  });

  it.each(["added", "changed", "removed"])("restarts for an MCP-only %s selection with equal versions and hooks", async change => {
    const old = declaration("old-server"), current = declaration("current-server");
    const w = world({ launchRecord: {}, runningOptions: ["--model", "opus", ...(change === "added" ? [] : old.args)],
      roleMcp: () => change === "removed" ? { args: [], warnings: [] } : current });
    // Exact argv is required for nonempty maps; flattened text remains deliberately unproved.
    w.setRows(w.rows.map(row => row.executableName === "claude" ? { ...row, argv: [CLAUDE, "--resume", TOKEN,
      "--model", "opus", ...(change === "added" ? [] : old.args)] } : row));
    const result = await planThenRun(w);
    expect(result).toMatchObject({ ok: true, outcome: "restarted", change: { applies: true, reasons: expect.arrayContaining([expect.stringContaining("MCP")]) } });
    expect(w.builds[0]?.args.join(" ")).not.toContain("old-server");
    expect(w.builds[0]?.args.join(" ").includes("current-server")).toBe(change !== "removed");
  });

  it("restarts with the role's servers and keeps the running denied MCP list", async () => {
    const current = declaration("docs-server");
    const settings = JSON.stringify({ deniedMcpServers: [{ serverName: "github" }] });
    const w = world({ launchRecord: {}, runningOptions: ["--settings", settings], roleMcp: () => current });
    expect(await planThenRun(w)).toMatchObject({ ok: true, outcome: "restarted" });
    const args = w.builds[0]!.args;
    expect(args.filter(arg => arg === "--settings")).toHaveLength(1);
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!).deniedMcpServers).toEqual([{ serverName: "github" }]);
    expect(args.slice(args.indexOf("--mcp-config"), args.indexOf("--mcp-config") + 2)).toEqual(current.args);
  });

  it("carries the seat's model choice and keeps the running denied MCP list", async () => {
    const settings = JSON.stringify({ deniedMcpServers: [{ serverName: "github" }] });
    const w = world({ savedModel: "sonnet", launchRecord: {}, runningOptions: ["--settings", settings, "--permission-mode", "auto"] });
    // A carried saved model isn't a reason to restart on its own.
    expect(await planThenRun(w, { restartAnyway: true })).toMatchObject({ ok: true, outcome: "restarted", launch: { model: "sonnet" } });
    const args = w.builds[0]!.args;
    expect(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2)).toEqual(["--model", "sonnet"]);
    expect(JSON.parse(args[args.lastIndexOf("--settings") + 1]!).deniedMcpServers).toEqual([{ serverName: "github" }]);
  });

  it("rejects a declaration edit between preview and execution before any stop", async () => {
    let current = declaration("preview-server");
    const w = world({ roleMcp: () => current });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok || !("fingerprint" in plan)) return;
    current = declaration("edited-server");
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "apply MCP", fingerprint: plan.fingerprint }))
      .toMatchObject({ ok: false, code: "plan_changed" });
    expect(effects(w.calls)).toEqual([]);
    expect(w.builds).toEqual([]);
  });

  it("does not restart for unchanged MCP maps even when other options follow them", async () => {
    const current = declaration("same-server"), args = [...current.args, "--model", "opus"];
    const w = world({ launchRecord: {}, roleMcp: () => current, runningOptions: args });
    w.setRows(w.rows.map(row => row.executableName === "claude" ? { ...row, argv: [CLAUDE, "--resume", TOKEN, ...args] } : row));
    expect(await planThenRun(w)).toMatchObject({ outcome: "nothing_to_change", change: { applies: false } });
    expect(effects(w.calls)).toEqual([]);
  });

  it("warns that an unmarked strict empty map survives an in-place restart", async () => {
    const w = world({ launchRecord: {}, runningOptions: ["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'] });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "nothing_to_change", warnings: expect.arrayContaining([
      expect.stringContaining("older OpenRig opt-out"),
      expect.stringContaining("stop"), expect.stringContaining("same conversation"),
    ]) });
    expect(effects(w.calls)).toEqual([]);
  });

  it.each([true, false])("restarts for an opt-out-only change (selected=%s)", async selected => {
    const w = world({ launchRecord: {}, ...(selected ? {} : { openrigMcpOptOut: true }),
      runningOptions: selected ? [] : ["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'] });
    if (selected) new RigRepository(w.db).setNodeClaudeMcp(w.node.id, "none");
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted", change: { applies: true } });
    expect(w.builds[0]?.args.includes("--strict-mcp-config")).toBe(selected);
    expect(w.builds[0]).toMatchObject({ mcpEnv: { OPENRIG_CLAUDE_MCP_OPTOUT: selected ? "1" : "0" } });
  });

  it("rejects an opt-out edit after preview even if restart-anyway is selected", async () => {
    const w = world({ launchRecord: {} });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok || !("fingerprint" in plan)) return;
    new RigRepository(w.db).setNodeClaudeMcp(w.node.id, "none");
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "apply MCP", fingerprint: plan.fingerprint, restartAnyway: true }))
      .toMatchObject({ ok: false, code: "plan_changed" });
    expect(effects(w.calls)).toEqual([]);
  });

  it("keeps an MCP-shaped value owned by another option out of change detection", async () => {
    const w = world({ launchRecord: {}, runningOptions: ["--system-prompt", "--mcp-config=rules.json"] });
    w.setRows(w.rows.map(row => row.executableName === "claude" ? { ...row,
      argv: [CLAUDE, "--resume", TOKEN, "--system-prompt", "--mcp-config=rules.json"] } : row));
    expect(await planThenRun(w)).toMatchObject({ outcome: "nothing_to_change", change: { applies: false } });
    expect(effects(w.calls)).toEqual([]);
  });
});

describe("rig seat restart --keep-conversation, Claude: nothing to change", () => {
  it.each([true, false, null])("shows the saved prompt choice (%s) and how to apply it without predicting effective settings", async value => {
    const w = world({ launchRecord: {}, claudeDenyInsteadOfPrompting: value });
    w.db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting = ? WHERE id = ?").run(value === null ? null : Number(value), w.node.id);
    const store = new AppliedLaunchObservationStore(w.db);
    const generation = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
    store.recordGeneration(generation, { ...observeClaudePermission(""), claudeDenyInsteadOfPrompting: value === null ? true : null });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({ change: { applies: false, reasons: [], unknown: [] }, savedNotApplied: expect.arrayContaining([
      expect.stringContaining(`Saved denyInsteadOfPrompting: ${value ?? "inherit"}`),
    ]) });
    expect(plan.savedNotApplied.join(" ")).toContain("--keep-conversation --restart-anyway");
    expect(plan.savedNotApplied.join(" ")).toContain("true in user, managed or authored --settings still wins");
    expect(w.builds).toEqual([]);
    expect(effects(w.calls)).toEqual([]);
    expect(await planThenRun(w)).toMatchObject({ outcome: "nothing_to_change" });
    expect(await planThenRun(w, { restartAnyway: true })).toMatchObject({ outcome: "restarted" });
    expect(store.readCurrent(w.node.id)?.claudeDenyInsteadOfPrompting).toBe(value);
  });

  it.each([[1, 0], [0, null], [null, 1]])("refuses a stale plan when the saved prompt choice changes from %s to %s", async (before, after) => {
    const w = world({ launchRecord: {} });
    w.db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting = ? WHERE id = ?").run(before, w.node.id);
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    w.db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting = ? WHERE id = ?").run(after, w.node.id);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "apply choice", fingerprint: plan.fingerprint, restartAnyway: true }))
      .toMatchObject({ ok: false, code: "plan_changed" });
    expect(effects(w.calls)).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it.each([undefined, { unknown: "settings_file" as const }])("keeps an unobserved last prompt choice under unknown (%j)", async applied => {
    const w = world({ launchRecord: {} });
    w.db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting = 1 WHERE id = ?").run(w.node.id);
    const store = new AppliedLaunchObservationStore(w.db);
    store.recordGeneration(w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid,
      { ...observeClaudePermission(""), ...(applied === undefined ? {} : { claudeDenyInsteadOfPrompting: applied }) });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ change: { applies: true, reasons: [], unknown: [expect.stringContaining("last launch's denyInsteadOfPrompting")] } });
    expect(w.builds).toEqual([]);
    expect(effects(w.calls)).toEqual([]);
  });

  it.each([0, null])("doesn't infer a recurring change from saved %s when an authored true was passed", async saved => {
    const w = world({ launchRecord: {}, runningOptions: ["--settings", '{"permissions":{"denyInsteadOfPrompting":true}}'] });
    w.db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting = ? WHERE id = ?").run(saved, w.node.id);
    const store = new AppliedLaunchObservationStore(w.db);
    store.recordGeneration(w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid,
      { ...observeClaudePermission(""), claudeDenyInsteadOfPrompting: true });
    expect(await planThenRun(w)).toMatchObject({ outcome: "nothing_to_change", change: { applies: false, reasons: [], unknown: [] } });
    expect(effects(w.calls)).toEqual([]);
  });

  it("shows an unreadable saved prompt choice without refusing the plan or repairing its bytes", async () => {
    const w = world({ launchRecord: {} });
    w.db.pragma("ignore_check_constraints = ON");
    w.db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting = 2 WHERE id = ?").run(w.node.id);
    w.db.pragma("ignore_check_constraints = OFF");
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: true, savedNotApplied: expect.arrayContaining([expect.stringContaining("Saved denyInsteadOfPrompting: unavailable")]) });
    expect(w.db.prepare("SELECT claude_deny_instead_of_prompting AS choice FROM nodes WHERE id = ?").get(w.node.id)).toEqual({ choice: 2 });
    expect(effects(w.calls)).toEqual([]);
  });

  it("conclusive: the version recorded at the running Claude's launch is the target's; no restart", async () => {
    const w = world({ launchRecord: {} });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ ok: true, outcome: "nothing_to_change", change: { applies: false, reasons: [], unknown: [] },
      launcher: { launcher: CLAUDE, retained: true, detail: expect.stringContaining("recorded at this Claude's launch") },
      versions: { runningBefore: { value: "2.1.300", detail: expect.stringContaining("read at this Claude's launch") }, target: { value: "2.1.300" } } });
    expect(effects(w.calls)).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  // #3245: with launch.claude_sideload off, what the relaunch leaves off is a change; nothing left off stays a no-op.
  it("with launch.claude_sideload off, a plugin-backed option or CLAUDE_CODE_PLUGIN_DIRS the running Claude has is a change", async () => {
    vi.stubEnv("OPENRIG_LAUNCH_CLAUDE_SIDELOAD", "false");
    try {
      const agent = world({ launchRecord: {}, seatEnv: {}, runningOptions: ["--agent", "openrig:reviewer", "--model", "opus", "--permission-mode", "auto"] });
      expect(await planThenRun(agent)).toMatchObject({ outcome: "restarted",
        change: { applies: true, reasons: ["launch.claude_sideload is off: the relaunch leaves off --agent"] } });
      const env = world({ launchRecord: {}, seatEnv: { CLAUDE_CODE_PLUGIN_DIRS: "/plugins/openrig-core" } });
      expect(await planThenRun(env)).toMatchObject({ outcome: "restarted",
        change: { applies: true, reasons: ["launch.claude_sideload is off: the relaunch leaves off the running Claude's CLAUDE_CODE_PLUGIN_DIRS"] } });
      const unread = world({ launchRecord: {}, seatEnv: null });
      expect(await planThenRun(unread)).toMatchObject({ outcome: "restarted", change: { applies: true, unknown: [expect.stringContaining("CLAUDE_CODE_PLUGIN_DIRS")] } });
      expect(await planThenRun(world({ launchRecord: {}, seatEnv: {} }))).toMatchObject({ outcome: "nothing_to_change", change: { applies: false, reasons: [], unknown: [] } });
    } finally { vi.unstubAllEnvs(); }
  });

  it("a plan shown before launch.claude_sideload changed is refused, though the arguments are the same", async () => {
    const w = world({ launchRecord: {}, seatEnv: {} });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    vi.stubEnv("OPENRIG_LAUNCH_CLAUDE_SIDELOAD", "false");
    try {
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x", fingerprint: plan.fingerprint, restartAnyway: true })).toMatchObject({ ok: false, code: "plan_changed" });
      expect(effects(w.calls)).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("--restart-anyway restarts a conclusive no-op", async () => {
    const w = world({ launchRecord: {} });
    const result = await planThenRun(w, { restartAnyway: true });
    expect(result).toMatchObject({ ok: true, outcome: "restarted" });
    expect(w.events()[0]).toMatchObject({ type: "seat.restart_in_place_started", runtime: "claude-code", restartAnyway: true });
  });

  it.each([
    ["no launch was recorded (a seat running before slice 03, or started outside OpenRig)", {}, "no version was recorded at its launch"],
    ["the launch couldn't read its version", { launchRecord: { version: null } }, "it couldn't be read at its launch"],
    ["the target's version can't be read now", { launchRecord: {}, versionUnreadable: true }, "the target's version"],
    ["the record is another process's", { launchRecord: { pid: 4242 } }, "no version was recorded at its launch"],
  ] as const)("unknown is not equality, and not an update: %s", async (_name, over, unknownText) => {
    const w = world(over as WorldOptions);
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({ change: { applies: true, reasons: [], unknown: [expect.stringContaining(unknownText)] } });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
  });

  it("an owned setting to set is a reason to restart even when the version is conclusive", async () => {
    const w = world({ launchRecord: {}, selection: { hookBridge: { on: true } } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ change: { applies: true, reasons: [expect.stringContaining("hook_bridge")] } });
  });
});

describe("rig seat restart --keep-conversation, Claude: the installed version (#3766 slice 03)", () => {
  const CLI = "/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js";
  const STABLE = "/home/u/.local/bin/claude";
  const V300 = "/home/u/.local/share/claude/versions/2.1.300";
  const V301 = "/home/u/.local/share/claude/versions/2.1.301";

  it("npm replaced Claude in place (same file, new version): a version change; the replacement's version is recorded at its launch", async () => {
    const w = world({ launchRecord: { executable: CLI }, launcherNow: { [CLAUDE]: { target: CLI, customScript: false } }, versions: { [CLI]: "2.1.301" },
      replacementExecutable: "/usr/local/bin/node" });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({ change: { applies: true, reasons: [expect.stringContaining("Claude 2.1.300 → 2.1.301")], unknown: [] },
      versions: { runningBefore: { value: "2.1.300" }, target: { executable: CLI, value: "2.1.301" } } });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted", newProcess: { pid: 300 },
      versions: { runningBefore: { value: "2.1.300" }, target: { value: "2.1.301" },
        observedAfter: { value: "2.1.301", detail: expect.stringContaining("Recorded at its launch") } } });
    expect(w.builds[0]!.executable).toBe(CLI);
    expect(w.launchRecord()).toMatchObject({ pid: 300, startedAt: LATER, launcher: CLAUDE, executable: CLI, version: "2.1.301", by: "restart_in_place" });
    const verify = await w.service.verifyRestartInPlace({ seatRef: SEAT }) as Record<string, any>;
    expect(verify).toMatchObject({ versions: { target: "2.1.301", observedAfter: { value: "2.1.301" } } });
  });

  // The relaunch's own environment, read through readEnvironment, names the rig its PATH leads to first: here the seat link
  // its launch put there, into a temp OpenRig home. The environment is read by pid: once pid 300 is another process after
  // that read, the record names no rig from it.
  it.skipIf(process.platform === "win32").each([
    ["the replacement's record names the rig its own PATH leads to: the seat link its launch put first", false],
    ["the replacement's record names no rig when its pid is another process's after its environment was read", true],
  ] as const)("%s", async (_name, reusedAtEnvRead) => {
    const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-restart-rig-")));
    try {
      const home = nodePath.join(root, "home");
      const pkg = nodePath.join(root, "openrig", "cli");
      const cli = nodePath.join(pkg, "dist", "index.js");
      fs.mkdirSync(nodePath.dirname(cli), { recursive: true });
      fs.writeFileSync(nodePath.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version: "0.8.4", bin: { rig: "dist/index.js" } }));
      fs.writeFileSync(cli, "#!/usr/bin/env node\n", { mode: 0o755 });
      const link = seatRigLinkPath(home, cli);
      fs.mkdirSync(nodePath.dirname(link), { recursive: true });
      fs.symlinkSync(cli, link);
      setDaemonRigCliForTest({ cli, openrigHome: home });
      const w = world({ seatEnv: { PATH: nodePath.dirname(link) }, replacementPidReusedAtEnvRead: reusedAtEnvRead });
      expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", newProcess: { pid: 300 } });
      if (!reusedAtEnvRead) expect(w.launchRecord()).toMatchObject({ pid: 300, by: "restart_in_place", rigCli: cli, rigVia: "seat-link" });
      else {
        expect(w.launchRecord()).toMatchObject({ pid: 300, by: "restart_in_place" });
        expect(w.launchRecord()).not.toHaveProperty("rigCli");
      }
    } finally {
      setDaemonRigCliForTest();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // The daemon gives the restart no lister of its own. A shared read of the process table already under way may have listed
  // the processes before the replacement's pid was reused, so its rig is confirmed by a census begun after the environment
  // read: here the shared read still lists the replacement, while the census shows the pid reused.
  it.skipIf(process.platform === "win32").each([
    ["names no rig when the census begun after its environment read shows the replacement's pid with another start time", true],
    ["names the rig when that census shows the replacement", false],
  ] as const)("with no lister of its own, the replacement's record %s, whatever a shared read under way lists", async (_name, reused) => {
    const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-restart-rig-")));
    try {
      const home = nodePath.join(root, "home");
      const pkg = nodePath.join(root, "openrig", "cli");
      const cli = nodePath.join(pkg, "dist", "index.js");
      fs.mkdirSync(nodePath.dirname(cli), { recursive: true });
      fs.writeFileSync(nodePath.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version: "0.8.4", bin: { rig: "dist/index.js" } }));
      fs.writeFileSync(cli, "#!/usr/bin/env node\n", { mode: 0o755 });
      const link = seatRigLinkPath(home, cli);
      fs.mkdirSync(nodePath.dirname(link), { recursive: true });
      fs.symlinkSync(cli, link);
      setDaemonRigCliForTest({ cli, openrigHome: home });
      const w = world({ seatEnv: { PATH: nodePath.dirname(link) }, replacementPidReusedAtEnvRead: reused, defaultLister: true });
      expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", newProcess: { pid: 300 } });
      expect(w.launchRecord()).toMatchObject({ pid: 300, by: "restart_in_place" });
      if (reused) expect(w.launchRecord()).not.toHaveProperty("rigCli");
      else expect(w.launchRecord()).toMatchObject({ rigCli: cli, rigVia: "seat-link" });
    } finally {
      setDaemonRigCliForTest();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // rig doctor's live read adds a rig to a launch record that names none. When that lands while the restart is still reading
  // a custom launcher's replacement's version, the restart's next write of that same process's record keeps it.
  it("a rig added to the replacement's record between the restart's writes is kept by its next write", async () => {
    const WRAPPER = "/home/u/bin/claude", SELECTED = "/opt/claude/current/claude", RIG = "/opt/openrig/cli/dist/index.js";
    const w = world({ launchRecord: { launcher: WRAPPER, executable: WRAPPER, version: "2.1.299" }, launcherNow: { [WRAPPER]: { target: WRAPPER, customScript: true } },
      versions: { [WRAPPER]: "2.1.300", [SELECTED]: "2.1.301" }, replacementExecutable: SELECTED });
    // The replacement's own environment (the default, empty) names no rig, so the restart's first record of it has none;
    // right after that write, rig doctor adds the rig it read, as it does to a record naming that process and no rig.
    const record = w.sessionRegistry.recordClaudeLaunch.bind(w.sessionRegistry);
    let added: boolean | null = null;
    w.sessionRegistry.recordClaudeLaunch = ((...args: Parameters<typeof record>) => {
      record(...args);
      if (args[1].by === "restart_in_place" && added === null) {
        added = w.sessionRegistry.recordClaudeLaunchRigCli(w.node.id, { pid: args[1].pid, startedAt: args[1].startedAt }, { rigCli: RIG, rigVia: "seat-link" });
      }
    }) as typeof record;
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", newProcess: { pid: 300 }, versions: { observedAfter: { value: "2.1.301" } } });
    expect(added).toBe(true);
    // The version write came after the rig was added, and kept it.
    expect(w.launchRecord()).toMatchObject({ pid: 300, startedAt: LATER, by: "restart_in_place", version: "2.1.301", rigCli: RIG, rigVia: "seat-link" });
  });

  it("the native installer repointed its launcher while the old version still exists: the relaunch runs the new version, not the old file", async () => {
    const w = world({ launchRecord: { launcher: STABLE, executable: V300 }, launcherNow: { [STABLE]: { target: V301, customScript: false } },
      versions: { [V300]: "2.1.300", [V301]: "2.1.301" }, replacementExecutable: V301 });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({ launcher: { launcher: STABLE, retained: true, target: V301 },
      versions: { runningBefore: { value: "2.1.300" }, target: { executable: V301, value: "2.1.301" } },
      change: { reasons: [expect.stringContaining("2.1.300 → 2.1.301")] } });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { value: "2.1.301", sameAsTarget: true } } });
    expect(w.builds[0]!.executable).toBe(V301);
  });

  // dev-review2's slice 03 should-fix: the one direct observation (the OS's file for the replacement) contradicting the
  // target withholds the credit.
  it("the OS names another file for the replacement than the target: the target's version isn't credited to it", async () => {
    const w = world({ launchRecord: { launcher: STABLE, executable: V300 }, launcherNow: { [STABLE]: { target: V301, customScript: false } },
      versions: { [V300]: "2.1.300", [V301]: "2.1.301" }, replacementExecutable: V300 });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", versions: { target: { value: "2.1.301" },
      observedAfter: { executable: V300, sameAsTarget: false, value: null, detail: expect.stringContaining("isn't credited") } } });
    expect(w.launchRecord()).toMatchObject({ pid: 300, version: null, versionNote: expect.stringContaining(`the OS names ${V300}`) });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ versions: { observedAfter: { value: null } } });
  });

  it("a launcher reconstructed once stays a reconstruction through the next relaunch's record, never retained", async () => {
    const w = world({ launchRecord: { launcher: "/opt/b/claude", launcherHow: "reconstructed when the pane was kept", launcherReconstructed: true },
      launcherNow: { "/opt/b/claude": { target: CLAUDE, customScript: false } } });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({ launcher: { launcher: "/opt/b/claude", retained: false, detail: expect.stringContaining("a reconstruction, carried forward") } });
    await planThenRun(w, { restartAnyway: true });
    expect(w.launchRecord()).toMatchObject({ pid: 300, launcher: "/opt/b/claude", launcherReconstructed: true });
  });

  it("a launcher reconstructed from the running Claude is named a reconstruction, and its version stays unknown", async () => {
    const w = world({ launcher: { launcher: "/opt/b/claude", target: "/opt/b/claude", detail: "reconstructed now from the running Claude (`claude` looked up on its own PATH); OpenRig didn't record its launch, so this is a reconstruction" } });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({ launcher: { launcher: "/opt/b/claude", retained: false, detail: expect.stringContaining("reconstruction") },
      versions: { runningBefore: { value: null } }, change: { applies: true, reasons: [] } });
    expect(w.builds).toEqual([]);
  });

  // The fixed-wrapper control: asked in the seat's environment, a wrapper that keeps its Claude is nothing to change.
  it("a custom wrapper that keeps its version: its choice is kept, nothing to change, and no update is claimed", async () => {
    const WRAPPER = "/home/u/bin/claude";
    const w = world({ launchRecord: { launcher: WRAPPER, executable: WRAPPER }, launcherNow: { [WRAPPER]: { target: WRAPPER, customScript: true } },
      versions: { [WRAPPER]: "2.1.300", [CLAUDE]: "2.1.300" } });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({ launcher: { launcher: WRAPPER, target: WRAPPER, customScript: true, detail: expect.stringContaining("custom launcher script") },
      versions: { runningBefore: { value: "2.1.300" }, target: { executable: WRAPPER, value: "2.1.300", detail: expect.stringContaining("in the seat's environment") } },
      change: { applies: false, reasons: [], unknown: [] } });
    expect(await planThenRun(w)).toMatchObject({ outcome: "nothing_to_change" });
    // Restarted anyway, it runs the wrapper, not a Claude behind it; the after-version is the replacement's own file's.
    const anyway = await planThenRun(w, { restartAnyway: true });
    expect(anyway).toMatchObject({ outcome: "restarted", versions: { observedAfter: { executable: CLAUDE, value: "2.1.300",
      detail: expect.stringContaining("the file the OS names for the replacement") } } });
    expect(w.builds[0]!.executable).toBe(WRAPPER);
  });

  // The maintainer's item 4: a wrapper's --version answer is a prediction, not what ran.
  it("a wrapper whose selected Claude is replaced between the probe and the launch: the after-version is the replacement file's, not the prediction", async () => {
    const WRAPPER = "/home/u/bin/claude", SELECTED = "/opt/claude/current/claude";
    // The probe asks the wrapper (2.1.300, from the Claude it selected then); by the launch, that file holds 2.1.301.
    const w = world({ launchRecord: { launcher: WRAPPER, executable: WRAPPER, version: "2.1.299" }, launcherNow: { [WRAPPER]: { target: WRAPPER, customScript: true } },
      versions: { [WRAPPER]: "2.1.300", [SELECTED]: "2.1.301" }, replacementExecutable: SELECTED });
    const result = await planThenRun(w) as Record<string, any>;
    expect(result).toMatchObject({ outcome: "restarted", versions: { target: { value: "2.1.300" },
      observedAfter: { executable: SELECTED, value: "2.1.301", detail: expect.stringContaining("predicted 2.1.300") } } });
    expect(w.launchRecord()).toMatchObject({ pid: 300, executable: WRAPPER, version: "2.1.301" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ versions: { observedAfter: { value: "2.1.301" } } });
  });

  // dev-review2's E1: a wrapper relaunch that ends before `restarted` never saves the prediction as what ran.
  it("a wrapper relaunch whose replacement isn't proven (native_unknown) records no version, only that it was a prediction", async () => {
    const WRAPPER = "/home/u/bin/claude";
    const w = world({ launchRecord: { launcher: WRAPPER, executable: WRAPPER, version: "2.1.299" }, launcherNow: { [WRAPPER]: { target: WRAPPER, customScript: true } },
      versions: { [WRAPPER]: "2.1.300" }, hook: { token: ROTATED, source: "startup" } });
    expect(await planThenRun(w)).toMatchObject({ outcome: "native_unknown" });
    expect(w.launchRecord()).toMatchObject({ pid: 300, executable: WRAPPER, version: null, versionNote: expect.stringContaining("a prediction") });
  });

  // dev-review2's E2: the replacement's own file, changed after the replacement started, isn't credited to it.
  it("a wrapper's replacement whose file changed after it started: observedAfter stays unknown", async () => {
    const WRAPPER = "/home/u/bin/claude";
    const w = world({ launchRecord: { launcher: WRAPPER, executable: WRAPPER, version: "2.1.299" }, launcherNow: { [WRAPPER]: { target: WRAPPER, customScript: true } },
      versions: { [WRAPPER]: "2.1.300", [CLAUDE]: "2.1.301" }, targetCtimeMs: Date.parse(LATER) + 60_000 });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { executable: CLAUDE, value: null,
      detail: expect.stringContaining("changed after the process started") } } });
    expect(w.launchRecord()).toMatchObject({ pid: 300, version: null, versionNote: expect.stringContaining("changed after the process started") });
  });

  // CodeRabbit via the maintainer's round 4: the replacement's file and version are read for the launched process by pid
  // and start time. A pid reused by another process (an older Claude) isn't the replacement, so nothing is credited.
  it("a wrapper's replacement whose pid is reused by another process after its pane check: no file or version is credited", async () => {
    const WRAPPER = "/home/u/bin/claude", OLD = "/opt/claude/old/claude";
    const w = world({ launchRecord: { launcher: WRAPPER, executable: WRAPPER, version: "2.1.299" }, launcherNow: { [WRAPPER]: { target: WRAPPER, customScript: true } },
      versions: { [WRAPPER]: "2.1.300", [CLAUDE]: "2.1.301", [OLD]: "2.1.250" }, pid300After: { startedAt: "other", executablePath: OLD } });
    const result = await planThenRun(w) as Record<string, any>;
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { executable: null, value: null } } });
    expect(JSON.stringify(result.versions.observedAfter)).not.toContain("2.1.250");
    expect(w.launchRecord()).toMatchObject({ pid: 300, version: null });
  });

  it("the same identity (pid and start time) after the pane check: its file and version are credited", async () => {
    const WRAPPER = "/home/u/bin/claude", OLD = "/opt/claude/old/claude";
    const w = world({ launchRecord: { launcher: WRAPPER, executable: WRAPPER, version: "2.1.299" }, launcherNow: { [WRAPPER]: { target: WRAPPER, customScript: true } },
      versions: { [WRAPPER]: "2.1.300", [CLAUDE]: "2.1.301", [OLD]: "2.1.250" }, pid300After: { startedAt: "same", executablePath: OLD } });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { executable: OLD, value: "2.1.250" } } });
    expect(w.launchRecord()).toMatchObject({ pid: 300, version: "2.1.250" });
  });

  // dev-review's round-4 nit: the OS's path read is by pid, so it counts only while a read after it still shows the
  // launched process (pid and start time).
  it("a replacement row without a path: the OS's by-pid path counts only while the launched process is read again after it", async () => {
    const WRAPPER = "/home/u/bin/claude", OLD = "/opt/claude/old/claude";
    const base = { launchRecord: { launcher: WRAPPER, executable: WRAPPER, version: "2.1.299" }, launcherNow: { [WRAPPER]: { target: WRAPPER, customScript: true } },
      versions: { [WRAPPER]: "2.1.300", [CLAUDE]: "2.1.301", [OLD]: "2.1.250" } } as const;
    const same = world({ ...base, pid300After: { startedAt: "sameAfterPathRead", osPath: OLD } });
    expect(await planThenRun(same), "still the launched process").toMatchObject({ outcome: "restarted", versions: { observedAfter: { executable: OLD, value: "2.1.250" } } });
    const reused = world({ ...base, pid300After: { startedAt: "changesAfterPathRead", osPath: OLD } });
    const result = await planThenRun(reused) as Record<string, any>;
    expect(result, `pid reused after the path read: ${JSON.stringify(result.versions)}`).toMatchObject({ outcome: "restarted", versions: { observedAfter: { executable: null, value: null } } });
    expect(reused.launchRecord()).toMatchObject({ pid: 300, version: null });
  });

  it("a wrapper's replacement whose file is replaced during its version read: the version read isn't credited, and stays unknown", async () => {
    // The maintainer's round 2, item 2. The wrapper is unchanged; the Claude it selected is replaced while --version runs.
    const WRAPPER = "/home/u/bin/claude";
    const w = world({ launchRecord: { launcher: WRAPPER, executable: WRAPPER, version: "2.1.299" }, launcherNow: { [WRAPPER]: { target: WRAPPER, customScript: true } },
      versions: { [WRAPPER]: "2.1.300", [CLAUDE]: "2.1.301" }, replacementChangedDuringRead: true });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { executable: CLAUDE, value: null,
      detail: expect.stringContaining("changed while its --version was read") } } });
    expect(w.launchRecord()).toMatchObject({ pid: 300, version: null, versionNote: expect.stringContaining("changed while its --version was read") });
  });

  it("a wrapper that chooses by environment is asked in the seat's; with the seat's environment unread, its answer can't justify nothing to change", async () => {
    const WRAPPER = "/home/u/bin/claude";
    const base = { launchRecord: { launcher: WRAPPER, executable: WRAPPER, version: "2.1.300" }, launcherNow: { [WRAPPER]: { target: WRAPPER, customScript: true } },
      // In the daemon's environment it picks the Claude the seat already runs; in the seat's, a newer one.
      versions: { [WRAPPER]: "2.1.300" }, versionsInSeatEnv: { [WRAPPER]: "2.1.301" } };
    const seat = world({ ...base, seatEnv: { CLAUDE_CHANNEL: "latest" }, cwd: { claude: "/work/app", shell: "/work/app" } });
    expect(await seat.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ versions: { target: { value: "2.1.301" } },
      change: { applies: true, reasons: [expect.stringContaining("2.1.300 → 2.1.301")] } });
    // Asked in the running Claude's environment and folder, as the relaunch will run it.
    expect(seat.versionAsks.filter((ask) => ask.executable === WRAPPER)).toEqual([{ executable: WRAPPER, env: true, cwd: "/work/app" }]);
    const unread = world({ ...base, seatEnv: null });
    const plan = await unread.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({ versions: { target: { value: "2.1.300", detail: expect.stringContaining("the daemon's environment") } },
      change: { applies: true, unknown: [expect.stringContaining("the Claude the custom launcher script selects in the seat's environment")] } });
    expect(await planThenRun(unread)).toMatchObject({ outcome: "restarted" });
  });

  it("unreadable versions: no update is claimed before or after", async () => {
    const w = world({ launchRecord: { version: null }, versionUnreadable: true });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted", change: { reasons: [] },
      versions: { runningBefore: { value: null }, target: { value: null }, observedAfter: { value: null, detail: expect.stringContaining("couldn't be read") } } });
    expect(w.launchRecord()).toMatchObject({ pid: 300, version: null, by: "restart_in_place" });
  });

  it("a target replaced between its version read and the relaunch: its version isn't credited to the replacement", async () => {
    const w = world({ launchRecord: {}, versions: { [CLAUDE]: "2.1.301" }, targetReplacedAtLaunch: true });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted", versions: { target: { value: "2.1.301" },
      observedAfter: { value: null, detail: expect.stringContaining("changed between reading its version and the launch") } } });
    expect(w.launchRecord()).toMatchObject({ pid: 300, version: null });
  });

  it("a target replaced after its stamp, while its version is read: the stamp is taken first, so the version isn't credited", async () => {
    const w = world({ launchRecord: {}, versions: { [CLAUDE]: "2.1.301" }, targetReplacedDuringRunRead: true });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", versions: { observedAfter: { value: null } } });
    expect(w.launchRecord()).toMatchObject({ pid: 300, version: null });
  });

  // dev-review's slice 03 must-fix: the launch could name only the file Claude runs (its environment unreadable, so no PATH
  // lookup; or a version-specific argv[0]). That file isn't the installation's launcher: relaunching it keeps its version,
  // so equal versions there say nothing about an update the launcher now selects.
  it.each([
    ["a record with no launcher (only the OS named the file)", { launcher: null, launcherHow: "only the OS's name for its executable (the resolved file, not a launcher) was found" }],
    ["a record whose launcher is a version-specific file", { launcher: V300 }],
  ])("%s: the launcher is unknown, never a no-op, after a native update", async (_name, record) => {
    const w = world({ launchRecord: { ...record, executable: V300 }, launcherNow: { [STABLE]: { target: V301, customScript: false } },
      versions: { [V300]: "2.1.300", [V301]: "2.1.301" },
      launcher: { launcher: null, target: V300, detail: `it couldn't be established: only the OS's name for its executable (the resolved file, not a launcher) was found; the relaunch runs ${V300}, the running Claude's own file` } });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({ launcher: { launcher: null, retained: false, target: V300 },
      change: { applies: true, reasons: [], unknown: [expect.stringContaining("the installation's launcher")] } });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted" });
    expect(w.builds[0]!.executable).toBe(V300);
    expect(w.launchRecord()).toMatchObject({ pid: 300, launcher: null, launcherHow: expect.stringContaining("no launcher") });
  });

  // The re-checks' shared must: "file, not launcher" by structure, not a version-shaped name. A Homebrew cask's resolved
  // file is `Caskroom/claude-code/<version>/claude`; a managed launch runs it as argv[0].
  describe("a Homebrew cask's resolved file, on real files", () => {
    const roots: string[] = [];
    afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
    function cask() {
      const root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-claude-cask-")));
      roots.push(root);
      const version = (v: string) => { const at = nodePath.join(root, "Caskroom", "claude-code", v, "claude");
        fs.mkdirSync(nodePath.dirname(at), { recursive: true }); fs.writeFileSync(at, "\x7fELF", { mode: 0o755 }); return at; };
      const C300 = version("2.1.300"), C301 = version("2.1.301");
      const bin = nodePath.join(root, "bin", "claude");
      fs.mkdirSync(nodePath.dirname(bin));
      fs.symlinkSync(C300, bin);
      const repoint = () => { fs.unlinkSync(bin); fs.symlinkSync(C301, bin); };
      return { C300, C301, bin, repoint, versions: { [C300]: "2.1.300", [C301]: "2.1.301" } };
    }
    const notFalseNoOp = (plan: Record<string, any>) => expect(plan.change.applies === false && plan.change.unknown.length === 0).toBe(false);

    // The maintainer's item 3: the seats already running when this ships have no launch record. A managed launch found
    // `claude` on the PATH it gave Claude, then ran the file that resolved to, so argv[0] names only that file.
    it("a managed seat with no record finds its launcher on the PATH its launch gave Claude: repointed with the old file kept, then removed, the relaunch runs the new version", async () => {
      const c = cask();
      const processPath = `/nowhere/bin:${nodePath.dirname(c.bin)}`;
      const seat = () => world({ managedCwd: "/work", runningFile: c.C300, realLauncher: true, processPath, versions: c.versions });
      c.repoint();
      for (const oldFile of ["kept", "removed"]) {
        if (oldFile === "removed") fs.rmSync(c.C300);
        const w = seat();
        const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
        expect(plan, `old file ${oldFile}`).toMatchObject({ launcher: { launcher: c.bin, retained: false, target: c.C301,
          detail: expect.stringContaining("the managed launch looked up `claude` on the PATH it gave Claude") },
          versions: { target: { executable: c.C301, value: "2.1.301" } }, change: { applies: true } });
        notFalseNoOp(plan);
        expect(await planThenRun(w), `old file ${oldFile}`).toMatchObject({ outcome: "restarted" });
        expect(w.builds[0]!.executable, `old file ${oldFile}`).toBe(c.C301);
        expect(w.launchRecord(), `old file ${oldFile}`).toMatchObject({ pid: 300, launcher: c.bin, launcherReconstructed: true, executable: c.C301 });
      }
    });

    // dev-review2's A: a record of this launch that names no launcher (a kept pane relaunched its file and looked nothing up)
    // stays unknown, as slice 03 decided; it isn't overridden by a lookup on PATH.
    it("a record of this launch naming no launcher isn't looked up on PATH: the launcher stays unknown, never a no-op", async () => {
      const c = cask();
      c.repoint();
      const w = world({ managedCwd: "/work", runningFile: c.C300, realLauncher: true, processPath: nodePath.dirname(c.bin), versions: c.versions,
        launchRecord: { launcher: null, launcherHow: "the launch named only the file it runs", executable: c.C300 } });
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
      expect(plan).toMatchObject({ launcher: { launcher: null, target: c.C300 }, change: { applies: true, unknown: [expect.stringContaining("the installation's launcher")] } });
      notFalseNoOp(plan);
      expect(w.launcherInputs.map((input) => input.typed)).toEqual([null]);
    });

    it("a managed seat with no record and no PATH to read, restarted twice, then bin/claude repointed: the launcher is unknown, never a no-op; with the old file removed, nothing runs", async () => {
      const c = cask();
      const w = world({ managedCwd: "/work", runningFile: c.C300, realLauncher: true, versions: c.versions });
      for (let restart = 0; restart < 2; restart++) {
        const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
        expect(plan, `restart ${restart + 1}`).toMatchObject({ launcher: { launcher: null, retained: false, target: c.C300 },
          change: { applies: true, unknown: [expect.stringContaining("the installation's launcher")] } });
        expect(await planThenRun(w), `restart ${restart + 1}`).toMatchObject({ outcome: "restarted" });
        expect(w.launchRecord(), `restart ${restart + 1}`).toMatchObject({ pid: 300 + 10 * restart, launcher: null, launcherHow: expect.stringContaining("no launcher") });
      }
      c.repoint();
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
      notFalseNoOp(plan);
      expect(plan).toMatchObject({ launcher: { launcher: null, target: c.C300 }, change: { applies: true, unknown: [expect.stringContaining("the installation's launcher")] } });
      fs.rmSync(c.C300);
      const gone = world({ managedCwd: "/work", runningFile: c.C300, realLauncher: true, versions: c.versions });
      expect(await gone.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "launch_unreadable" });
    });

    it("a record naming its bin link: the relaunch follows the link to the new version", async () => {
      const c = cask();
      c.repoint();
      const linked = world({ managedCwd: "/work", runningFile: c.C300, realLauncher: true, versions: c.versions,
        launchRecord: { launcher: c.bin, executable: c.C300 } });
      expect(await linked.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ launcher: { launcher: c.bin, retained: true, target: c.C301 },
        versions: { runningBefore: { value: "2.1.300" }, target: { executable: c.C301, value: "2.1.301" } }, change: { applies: true, reasons: [expect.stringContaining("2.1.300 → 2.1.301")] } });
    });
  });

  // dev-review2's re-check gap B: a launcher the restart itself reconstructed is recorded as one, and read back as one.
  it("a launcher the restart reconstructs is recorded as a reconstruction, and the next plan doesn't retain it", async () => {
    const w = world();
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", launcher: { launcher: CLAUDE, retained: false } });
    expect(w.launchRecord()).toMatchObject({ pid: 300, launcher: CLAUDE, launcherReconstructed: true,
      launcherHow: "reconstructed by the in-place restart from the previous Claude's command line and PATH", by: "restart_in_place" });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ launcher: { launcher: CLAUDE, retained: false,
      detail: expect.stringContaining("a reconstruction, carried forward") } });
  });

  it("a reconstruction looks up `claude` on the running Claude's PATH first: typed by a classic seat's launch, looked up by a managed one's", async () => {
    const classic = world();
    await classic.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(classic.launcherInputs.map((input) => [input.typed, input.lookedUpBy])).toEqual([["claude", "classic"]]);
    const managed = world({ managedCwd: "/work" });
    await managed.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(managed.launcherInputs.map((input) => [input.typed, input.lookedUpBy])).toEqual([["claude", "managed"]]);
  });

  // #4488: with no record of this very process (a move's successor, a launch OpenRig didn't record), the seat's most
  // recent record is its start path, before any reconstruction; its version belongs to another process.
  it("with no record of this process, the seat's latest record is the launcher it restarts through", async () => {
    const WRAP = "/opt/seat-wrapper/claude";
    const w = world({ launcherNow: { [WRAP]: { target: CLAUDE, customScript: true } } });
    w.sessionRegistry.recordClaudeLaunch(w.session.id, { pid: 999, startedAt: LSTART, launcher: WRAP, launcherHow: "the pane shell's `claude`, as it resolved it at this launch",
      paneShell: "path", executable: WRAP, version: "2.1.299", by: "startup", recordedAt: "2026-10-12T18:00:00.000Z" });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan, JSON.stringify(plan)).toMatchObject({ launcher: { launcher: WRAP, customScript: true }, versions: { runningBefore: { value: null } } });
    expect(w.launcherInputs, "no lookup on the running Claude's PATH").toEqual([]);
  });

  // A seat record whose launcher was since removed isn't how this process started: the restart reconstructs, as before
  // records. This process's own record still refuses when its launcher is gone.
  it("a seat record whose launcher no longer resolves falls back to reconstruction; this process's own record still refuses", async () => {
    const GONE = "/opt/removed-wrapper/claude";
    const w = world({ launcherNow: { [GONE]: null } });
    w.sessionRegistry.recordClaudeLaunch(w.session.id, { pid: 999, startedAt: LSTART, launcher: GONE, launcherHow: "the pane shell's `claude`, as it resolved it at this launch",
      paneShell: "path", executable: GONE, version: "2.1.299", by: "startup", recordedAt: "2026-10-12T18:00:00.000Z" });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan, JSON.stringify(plan)).toMatchObject({ launcher: { launcher: CLAUDE, retained: false } });
    expect(w.launcherInputs.map((input) => input.typed)).toEqual(["claude"]);
    const own = world({ launchRecord: { launcher: GONE }, launcherNow: { [GONE]: null } });
    expect(await own.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "launch_unreadable" });
  });

  it.each(["alias", "function"] as const)("a seat whose pane shell's `claude` was a shell %s: the plan names the file a restart relaunches instead", async (kind) => {
    const w = world({ launchRecord: { launcher: null, launcherHow: `the pane shell's \`claude\` is an ${kind}; only that shell can run it again`, paneShell: kind } });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan.change.unknown.join(" | "), JSON.stringify(plan.change))
      .toContain(`a shell ${kind} in its pane, which a restart in place doesn't run; it relaunches ${plan.launcher.target} instead`);
  });

  it("--verify credits only the replacement's own record, not one for another process or another launch", async () => {
    const w = world({ launchRecord: { executable: CLI }, launcherNow: { [CLAUDE]: { target: CLI, customScript: false } }, versions: { [CLI]: "2.1.301" },
      replacementExecutable: "/usr/local/bin/node" });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", newProcess: { pid: 300, startedAt: LATER } });
    const own = w.launchRecord()!;
    const sessions = new SessionRegistry(w.db);
    for (const other of [{ ...own, pid: 999 }, { ...own, startedAt: "Mon Oct 12 21:00:00 2026" }, { ...own, by: "startup" as const }]) {
      sessions.recordClaudeLaunch(w.session.id, { ...other, version: "2.1.999" });
      expect(await w.service.verifyRestartInPlace({ seatRef: SEAT }), JSON.stringify(other)).toMatchObject({ versions: { observedAfter: { value: null } } });
    }
    sessions.recordClaudeLaunch(w.session.id, own);
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ versions: { observedAfter: { value: "2.1.301" } } });
  });
});


describe.each(["shell_backed", "direct_native"] as const)("rig seat restart --keep-conversation, Claude (%s)", (shape) => {
  // #3245: with launch.claude_sideload off the relaunch leaves off what a fresh launch would (the seat's own agent, which only
  // its generated plugin registers), and gets no CLAUDE_CODE_PLUGIN_DIRS from the pane's shell or session, which a launch with
  // the setting on left there. (A running --plugin-dir isn't read as a Claude resume, so such a seat isn't restarted in place.)
  it("with launch.claude_sideload off, relaunches without the seat's plugin-backed agent or CLAUDE_CODE_PLUGIN_DIRS", async () => {
    vi.stubEnv("OPENRIG_LAUNCH_CLAUDE_SIDELOAD", "false");
    try {
      const running = ["--agent", "openrig:reviewer", "--model", "opus", "--permission-mode", "auto"];
      const w = world({ shape, runningOptions: running });
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
      expect(plan.launch.notCarried).toEqual(["--agent"]);
      expect(plan.warnings).toContain("claude_sideload_off: not carried from the running Claude, because launch.claude_sideload is off and each loads through a plugin: --agent openrig:reviewer");
      expect(await planThenRun(w)).toMatchObject({ ok: true, outcome: "restarted" });
      expect(w.builds).toEqual([{ resumeToken: TOKEN, executable: CLAUDE, args: ["--model", "opus", "--permission-mode", "auto"],
        liveArgs: running, configDir: "/home/u/.claude-seat", claudeSideload: false }]);
      if (shape === "direct_native") expect(w.respawns).toEqual([expect.objectContaining({ removeEnv: ["CLAUDE_CODE_PLUGIN_DIRS"] })]);
    } finally { vi.unstubAllEnvs(); }
  });

  it("stops Claude once and resumes the same conversation in the same pane, with the same occupant", async () => {
    const w = world({ shape });
    const rowsBefore = w.sessionRows();
    const result = await planThenRun(w);
    expect(result).toMatchObject({
      ok: true, outcome: "restarted", paneShape: shape, pane: "%1",
      oldProcess: { pid: w.top }, newProcess: { pid: 300, startedAt: LATER },
      conversation: { requested: TOKEN, observed: TOKEN, rotation: null },
      versions: { observedAfter: { executable: CLAUDE, sameAsTarget: true } },
    });
    // One exact-id resume, built from the running launch.
    expect(w.builds).toEqual([{ resumeToken: TOKEN, executable: CLAUDE, args: ["--model", "opus", "--permission-mode", "auto"],
      liveArgs: ["--model", "opus", "--permission-mode", "auto"], configDir: "/home/u/.claude-seat" }]);
    if (shape === "shell_backed") {
      expect(effects(w.calls)).toEqual(["signal 200 TERM", `send exec ${CLAUDE} --model opus --permission-mode auto --resume ${TOKEN}`]);
    } else {
      // The restart holds the pane, then the shared cutover sets it again before its signal (as for Codex).
      expect(effects(w.calls)).toEqual(["remain-on-exit on", "signal 100 TERM", `respawn exec ${CLAUDE} --model opus --permission-mode auto --resume ${TOKEN}`,
        "verifyRestartInPane", "restore remain-on-exit null"]);
    }
    // Same occupant: no new session row, the stored conversation unchanged.
    expect(w.sessionRows()).toEqual(rowsBefore);
    expect(w.stored()).toBe(TOKEN);
    expect(w.events().map((e) => [e.type, e.outcome ?? null])).toEqual([["seat.restart_in_place_started", null], ["seat.restart_in_place_finished", "restarted"]]);
    expect(w.events()[1]).toMatchObject({ sessionId: w.session.id, runtime: "claude-code", conversationId: TOKEN, newPid: 300, executable: CLAUDE, targetVersion: "2.1.300" });
  });

  it("a Claude that survives TERM and KILL is reported not started, with nothing resumed and its conversation proof kept", async () => {
    const w = world({ shape, ignoresSignals: true, storedByRotation: true });
    const before = w.resumeRow();
    const result = await planThenRun(w);
    // Nothing was dispatched, so the running Claude's rotation proof (#1077) is untouched and it can be planned again.
    expect(w.resumeRow()).toEqual(before);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, conversation: { proof: "rotation" } });
    expect(result).toMatchObject({ ok: true, outcome: "not_started" });
    // The original Claude still runs: a resume run beside it would put a second Claude on the conversation.
    expect(result).not.toHaveProperty("recoveryCommand");
    if (shape === "direct_native") expect(result).toMatchObject({ observedAfterStop: { pane: "present", process: "running" } });
    expect(w.calls.some((call) => call.startsWith("send ") || call.startsWith("respawn "))).toBe(false);
    expect(w.events().at(-1)).toMatchObject({ type: "seat.restart_in_place_finished" });
  });

  // dev-review's should-fix: the whole chain observed running is never offered a resume, whatever the pane reads.
  it.each(["gone", "unreadable"] as const)("a chain that survives the stop with the pane %s: native_unknown, no recovery command", async (paneAfterStop) => {
    const w = world({ shape, ignoresSignals: true, paneAfterStop });
    const result = await planThenRun(w) as Record<string, any>;
    expect(result).toMatchObject({ ok: true, outcome: "native_unknown", observedAfterStop: { pane: paneAfterStop === "gone" ? "gone" : "unknown", process: "running" },
      remainingStep: expect.stringMatching(/of the original Claude's chain still runs?\b.*before resuming the conversation/) });
    expect(result).not.toHaveProperty("recoveryCommand");
    expect(w.calls.some((call) => call.startsWith("send ") || call.startsWith("respawn "))).toBe(false);
  });

  // dev-review's nit 3: a survivor that exits before its KILL is checked isn't killed, so the stop isn't "forced".
  it("a Claude that exits just past the TERM window, before its KILL: graceful, no KILL sent", async () => {
    const w = world({ shape, ignoresSignals: true, exitsBeforeKill: true });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted", stop: { path: "graceful", detail: expect.stringContaining("no KILL was sent") } });
    expect(w.calls.filter((call) => / KILL$/.test(call) && call.startsWith("signal "))).toEqual([]);
  });

  it("resume-not-found: incomplete, no fresh conversation, the recovery command named", async () => {
    const w = world({ shape, launch: { ok: false, error: "No conversation found", recovery: "retry_fresh" } as HarnessLaunchResult });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ ok: true, outcome: "incomplete", remainingStep: expect.stringContaining("no fresh conversation was started"),
      recoveryCommand: RECOVERY });
    expect(w.builds).toHaveLength(1);
  });

  it("a replacement waiting for input (or still starting) gets no recovery command: a resume beside it would put two on the conversation", async () => {
    const w = world({ shape, launch: { ok: false, error: "Claude is waiting at a prompt", recovery: "attention_required" } as HarnessLaunchResult });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "incomplete", remainingStep: expect.stringContaining("Resolve what Claude shows in the pane") });
    expect(result).not.toHaveProperty("recoveryCommand");
  });

  it.each([false, true])("a retained attention replacement updates only a defined status line decision (defined=%s)", async defined => {
    const decision = { decision: "kept_custom", layer: "local", collectorAdded: false } as const;
    const w = world({ shape, ...(defined ? { statusLineDecision: decision } : {}),
      launch: { ok: false, error: "Claude is waiting at a prompt", recovery: "attention_required" } as HarnessLaunchResult });
    const store = new AppliedLaunchObservationStore(w.db);
    const generation = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
    const prior = { ...observeClaudePermission("--permission-mode auto"), claudeAutoMode: null,
      statusLineDecision: { decision: "collector_added", collectorAdded: true } as const };
    expect(store.recordGeneration(generation, prior)).toBe(true);
    const before = w.db.prepare("SELECT * FROM applied_launch_observations WHERE generation_uuid = ?").get(generation);
    const priorObservation = store.readCurrent(w.node.id);
    expect(await planThenRun(w)).toMatchObject({ outcome: "incomplete" });
    expect(store.readCurrent(w.node.id)).toEqual({ ...priorObservation,
      statusLineDecision: defined ? decision : prior.statusLineDecision });
    if (!defined) {
      expect(w.db.prepare("SELECT * FROM applied_launch_observations WHERE generation_uuid = ?").get(generation)).toEqual(before);
    }
  });

  it("a replacement other than the one the launch pinned, proven in the pane, isn't reported as the replacement", async () => {
    // The launch pinned 999; the pane's Claude on the conversation is another process (300).
    const w = world({ shape, launch: { ok: true, launchedProcess: { pid: 999, startedAt: LATER } } as HarnessLaunchResult });
    const result = await planThenRun(w);
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: "native_unknown" });
    expect(result.newProcess).toBeUndefined();
    expect(w.launchRecord()?.pid).not.toBe(999);
  });

  it("a reused pid: the launch pinned the pane's pid with another start time, so the pane's Claude isn't that process", async () => {
    // The pane's Claude is pid 300 started at LATER; the launch pinned pid 300 started earlier (the pid's previous owner).
    const w = world({ shape, launch: { ok: true, launchedProcess: { pid: 300, startedAt: LSTART } } as HarnessLaunchResult });
    const result = await planThenRun(w);
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: "native_unknown" });
    expect(result.newProcess).toBeUndefined();
    expect(w.launchRecord()?.startedAt).not.toBe(LSTART);
  });

  it("the settings files the running Claude names are kept by the build (its captured arguments go with the composed ones)", async () => {
    const w = world({ shape });
    await planThenRun(w);
    expect(w.builds[0]?.liveArgs).toEqual(["--model", "opus", "--permission-mode", "auto"]);
  });

  it("resumes in the folder the running Claude runs in, not the seat's recorded one", async () => {
    const w = world({ shape, cwd: { claude: "/work/sub", shell: "/work/sub" } });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", launch: { cwd: "/work/sub" } });
    expect(w.builds[0]!.cwd).toBe("/work/sub");
  });

  it("leaves a sibling seat's panes and processes alone", async () => {
    const w = world({ shape, sibling: true });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    expect(w.calls.filter((call) => /\b(500|600)\b/.test(call))).toEqual([]);
    expect(w.rows.filter((row) => row.pid === 500 || row.pid === 600)).toHaveLength(2);
  });
});

describe("rig seat restart --keep-conversation, Claude: the stop", () => {
  for (const shape of ["shell_backed", "direct_native"] as const) {
    it(`${shape}: a pane whose Claude changed after the plan's observation, before the TERM, gets no signal: not started`, async () => {
      for (const change of ["process", "terminal"] as const) {
        const w = world({ shape, changesBeforeStop: change });
        const result = await planThenRun(w);
        expect(result, change).toMatchObject({ outcome: "not_started", message: expect.stringMatching(/^Nothing was stopped: /) });
        expect(result, change).not.toHaveProperty("recoveryCommand");
        expect(w.calls.filter((call) => call.startsWith("signal ")), change).toEqual([]);
        expect(w.calls.some((call) => call.startsWith("respawn ") || call.startsWith("send ")), change).toBe(false);
        if (shape === "direct_native") expect(w.calls, change).toContain("restore remain-on-exit null");
      }
    });

    // The maintainer's round 2, item 1: the check held and the TERM was attempted, but the command failed, so it may have
    // reached Claude. That is never "not started" unread: the chain is read with the shared observer, the direct pane
    // stays held until its state is known, and nothing more is sent or resumed.
    it(`${shape}: a TERM that fails after its check, with the chain then gone: incomplete as observed, the pane kept held, nothing more sent`, async () => {
      const w = world({ shape, termFails: "gone" });
      const result = await planThenRun(w);
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: "incomplete", observedAfterStop: { process: "exited" },
        message: expect.stringContaining("whether it reached the process is unknown"), recoveryCommand: RECOVERY });
      expect(w.calls.filter((call) => call.startsWith("signal")), "one attempt, then nothing").toEqual([`signal-failed ${w.top} TERM`]);
      expect(w.calls.some((call) => call.startsWith("respawn ") || call.startsWith("send ")), "no resume").toBe(false);
      if (shape === "direct_native") {
        expect(result).toMatchObject({ paneHeld: { option: "remain-on-exit", value: "on" } });
        expect(w.calls.some((call) => call.startsWith("restore remain-on-exit"))).toBe(false);
      }
    });

    it(`${shape}: a failed TERM that did reach Claude: it exits within the window it's given, and is reported exited, not not_started`, async () => {
      const w = world({ shape, termFails: "exitsInWindow" });
      const result = await planThenRun(w);
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: "incomplete", observedAfterStop: { process: "exited" } });
      expect(w.calls.filter((call) => call.startsWith("signal")), "one attempt, then a wait").toEqual([`signal-failed ${w.top} TERM`]);
      expect(w.calls.some((call) => call.startsWith("respawn ") || call.startsWith("send "))).toBe(false);
      if (shape === "direct_native") expect(result).toMatchObject({ paneHeld: { option: "remain-on-exit", value: "on" } });
    });

    it(`${shape}: a failed TERM with the chain still whole after the window: not_started as observed, no command, nothing more sent, the hold kept`, async () => {
      const w = world({ shape, termFails: "whole" });
      const result = await planThenRun(w);
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: "not_started", observedAfterStop: { process: "running" },
        message: expect.stringContaining("still running (observed)") });
      expect(result).not.toHaveProperty("recoveryCommand");
      expect(w.calls.filter((call) => call.startsWith("signal"))).toEqual([`signal-failed ${w.top} TERM`]);
      if (shape === "direct_native") {
        expect(result).toMatchObject({ paneHeld: { option: "remain-on-exit", value: "on" } });
        expect(w.calls.some((call) => call.startsWith("restore remain-on-exit"))).toBe(false);
      }
    });

    it(`${shape}: a KILL whose command fails after its check says it was attempted, and nothing more is sent`, async () => {
      const w = world({ shape, ignoresSignals: true, killFails: true });
      const result = await planThenRun(w);
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: "not_started",
        message: expect.stringContaining(`KILL to pid ${w.top} was attempted after its check held, but it failed`) });
      expect(result.message, "a failed KILL isn't reported as one never sent").not.toContain("KILL wasn't sent");
      expect(w.calls.filter((call) => call.startsWith("signal"))).toEqual([`signal ${w.top} TERM`, `signal-failed ${w.top} KILL`]);
    });

    it(`${shape}: a failed KILL that did land: Claude exits within the window it's given, and is reported exited`, async () => {
      const w = world({ shape, ignoresSignals: true, killFails: "exitsInWindow" });
      const result = await planThenRun(w);
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: "incomplete", observedAfterStop: { process: "exited" } });
      expect(w.calls.filter((call) => call.startsWith("signal"))).toEqual([`signal ${w.top} TERM`, `signal-failed ${w.top} KILL`]);
      expect(w.calls.some((call) => call.startsWith("respawn ") || call.startsWith("send "))).toBe(false);
    });

    it(`${shape}: the same failed TERM with the chain partly running, or unreadable: native_unknown, no recovery command, the pane kept held`, async () => {
      for (const after of ["partial", "unreadable"] as const) {
        const w = world({ shape, shim: true, termFails: after });
        const result = await planThenRun(w);
        expect(result, `${after}: ${JSON.stringify(result)}`).toMatchObject({ outcome: "native_unknown",
          observedAfterStop: { process: after === "partial" ? "partial" : "unknown" } });
        expect(result, after).not.toHaveProperty("recoveryCommand");
        expect(w.calls.filter((call) => call.startsWith("signal")), after).toHaveLength(1);
        expect(w.calls.some((call) => call.startsWith("respawn ") || call.startsWith("send ")), after).toBe(false);
        if (shape === "direct_native") {
          expect(result, after).toMatchObject({ paneHeld: { option: "remain-on-exit", value: "on" } });
          expect(w.calls.some((call) => call.startsWith("restore remain-on-exit")), after).toBe(false);
        }
      }
    });

    // The maintainer's round 3: a zombie (state Z, its pid and start time unchanged) has exited, in the shared observer
    // as in the stop's own wait.
    it(`${shape}: a failed TERM, then the whole chain zombies with the pane present: exited, incomplete with the recovery command, nothing more sent`, async () => {
      const w = world({ shape, shim: true, termFails: "zombie" });
      const result = await planThenRun(w);
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: "incomplete", observedAfterStop: { pane: "present", process: "exited" }, recoveryCommand: RECOVERY });
      expect(w.calls.filter((call) => call.startsWith("signal"))).toEqual([`signal-failed ${w.top} TERM`]);
      expect(w.calls.some((call) => call.startsWith("respawn ") || call.startsWith("send "))).toBe(false);
      if (shape === "direct_native") {
        expect(result).toMatchObject({ paneHeld: { option: "remain-on-exit", value: "on" } });
        expect(w.calls.some((call) => call.startsWith("restore remain-on-exit"))).toBe(false);
      }
    });

    it(`${shape}: a failed TERM, then a mix of live and zombie links: partial, native_unknown, no recovery command`, async () => {
      const w = world({ shape, shim: true, termFails: "zombieMix" });
      const result = await planThenRun(w);
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: "native_unknown", observedAfterStop: { process: "partial" } });
      expect(result).not.toHaveProperty("recoveryCommand");
      expect(w.calls.filter((call) => call.startsWith("signal"))).toEqual([`signal-failed ${w.top} TERM`]);
      expect(w.calls.some((call) => call.startsWith("respawn ") || call.startsWith("send "))).toBe(false);
    });

    // The maintainer's round 4, item 2: an empty pane list from a tmux that didn't answer is a pane that couldn't be read,
    // not a pane that's gone: the hold is kept and the step says to check the pane.
    it(`${shape}: a failed TERM, the chain exited, and tmux not answering the pane read: pane unknown, the hold kept, check the pane before resuming`, async () => {
      const w = world({ shape, termFails: "gone", paneAfterStop: "unreachable" });
      const result = await planThenRun(w);
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: "incomplete", observedAfterStop: { pane: "unknown", process: "exited" },
        recoveryCommand: RECOVERY, remainingStep: expect.stringContaining("couldn't be read") });
      expect(result.remainingStep).not.toContain("pane is gone");
      if (shape === "direct_native") {
        expect(result).toMatchObject({ paneHeld: { option: "remain-on-exit", value: "on" } });
        expect(w.calls.some((call) => call.startsWith("restore remain-on-exit"))).toBe(false);
      }
    });

    it(`${shape}: the same unanswered pane read with the chain still running, or all zombies, or unreadable`, async () => {
      for (const [termFails, outcome, process] of [["whole", "native_unknown", "running"], ["zombie", "incomplete", "exited"], ["unreadable", "native_unknown", "unknown"]] as const) {
        const w = world({ shape, shim: true, termFails, paneAfterStop: "unreachable" });
        const result = await planThenRun(w);
        expect(result, `${termFails}: ${JSON.stringify(result)}`).toMatchObject({ outcome, observedAfterStop: { pane: "unknown", process } });
        if (outcome === "native_unknown") expect(result, termFails).not.toHaveProperty("recoveryCommand");
        if (shape === "direct_native") expect(result, termFails).toMatchObject({ paneHeld: { option: "remain-on-exit", value: "on" } });
        expect(w.calls.some((call) => call.startsWith("respawn ") || call.startsWith("send ")), termFails).toBe(false);
      }
    });

    // The maintainer's round 4, item 1: the adapter refusing before it calls the restart's check is the guard's result,
    // with its own message; a KILL refused that way stops the KILLs.
    it(`${shape}: a TERM the adapter refuses before its check: not_started with the adapter's message, nothing sent`, async () => {
      const w = world({ shape, guardRefusesEarly: "TERM" });
      const result = await planThenRun(w);
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: "not_started", message: expect.stringContaining("Managed pane identity unavailable or changed") });
      expect(result.message).not.toContain("isn't the one the plan observed");
      expect(w.calls.filter((call) => call.startsWith("signal") || call.startsWith("guard-refused"))).toEqual([`guard-refused ${w.top} TERM`]);
    });

    it(`${shape}: a KILL the adapter refuses before its check: no further KILL to the chain's other processes`, async () => {
      const w = world({ shape, shim: true, ignoresSignals: true, guardRefusesEarly: "KILL" });
      const result = await planThenRun(w);
      expect(result.message, JSON.stringify(result)).toContain("Managed pane identity unavailable or changed");
      const kills = w.calls.filter((call) => call.endsWith(" KILL"));
      expect(kills, "one KILL refused, none after it").toHaveLength(1);
      expect(kills[0]).toMatch(/^guard-refused /);
    });

    it(`${shape}: a pane whose terminal can't be read is left alone`, async () => {
      const w = world({ shape, terminalUnreadable: true });
      expect(await planThenRun(w)).toMatchObject({ outcome: "not_started", message: expect.stringMatching(/terminal .* couldn't be read/) });
      expect(w.calls.filter((call) => call.startsWith("signal ") || call.startsWith("remain-on-exit"))).toEqual([]);
    });
  }

  it("under a launcher shim that spawns Claude, waits for the Claude too (KILL) before resuming: never two on one conversation", async () => {
    const w = world({ shim: true });
    // The stop is named forced: the Claude the shim started took KILL.
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", stop: { path: "forced", detail: expect.stringMatching(/pid 201 was killed/) } });
    expect(effects(w.calls).slice(0, 2)).toEqual(["signal 200 TERM", "signal 201 KILL"]);
    expect(w.runningAtDispatch).toEqual([[]]);
  });

  it("direct: under a launcher shim, the Claude it started is gone too (KILL) before the respawn: never two on one conversation", async () => {
    const w = world({ shape: "direct_native", shim: true });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", stop: { path: "forced", detail: expect.stringMatching(/pid 101 was killed/) } });
    const kill = w.calls.indexOf("signal 101 KILL");
    expect(kill).toBeGreaterThan(w.calls.indexOf("signal 100 TERM"));
    expect(kill).toBeLessThan(w.calls.findIndex((call) => call.startsWith("respawn ")));
    expect(w.runningAtDispatch).toEqual([[]]);
  });

  it("direct: a Claude the shim started that survives TERM and KILL is reported (the chain partly stopped), nothing is respawned, and the proof is kept", async () => {
    const w = world({ shape: "direct_native", shim: true, shimChildSurvives: true, storedByRotation: true });
    const before = w.resumeRow();
    // The shim (100) is gone and its Claude (101) still runs: not "nothing was stopped" (the maintainer's item 9), and no
    // resume is offered beside the Claude still running.
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "native_unknown", message: expect.stringMatching(/pid 101 survived TERM and KILL/),
      observedAfterStop: { pane: "present", process: "partial" }, paneHeld: { option: "remain-on-exit" },
      remainingStep: expect.stringMatching(/^Process 101 of the original Claude's chain still runs\./) });
    expect(result).not.toHaveProperty("recoveryCommand");
    expect(w.calls.filter((call) => call.startsWith("signal "))).toEqual(["signal 100 TERM", "signal 101 KILL"]);
    expect(w.calls.some((call) => call.startsWith("respawn "))).toBe(false);
    expect(w.resumeRow()).toEqual(before);
  });

  for (const shape of ["shell_backed", "direct_native"] as const) {
    it(`${shape}: a hook waiter or plugin server under Claude, whose arguments only mention claude, is neither waited on nor signalled`, async () => {
      const w = world({ shape, claudeChildren: true });
      expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
      expect(w.calls.filter((call) => /\b70[01]\b/.test(call))).toEqual([]);
    });
  }

  it("a managed seat restarts in its recorded folder as recorded, when that is Claude's folder by another spelling; another folder is refused in the plan", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-claude-restart-cwd-"));
    try {
      const real = nodePath.join(root, "real");
      fs.mkdirSync(real);
      const link = nodePath.join(root, "link");
      fs.symlinkSync(real, link);
      // The OS reports Claude's folder resolved; the managed launch takes only the seat's recorded spelling.
      const resolved = fs.realpathSync(real);
      const w = world({ managedCwd: link, cwd: { claude: resolved, shell: resolved } });
      expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", launch: { cwd: resolved } });
      expect(w.builds[0]!.cwd).toBe(link);
      const other = world({ managedCwd: link, cwd: { claude: "/work/elsewhere", shell: "/work/elsewhere" } });
      expect(await other.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "relaunch_unavailable",
        detail: { claudeCwd: "/work/elsewhere", seatCwd: link } });
      expect(effects(other.calls)).toEqual([]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("Claude exited but the pane's shell isn't back: incomplete, nothing typed, the proof kept", async () => {
    const w = world({ shellNotBack: true, storedByRotation: true });
    const before = w.resumeRow();
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "incomplete", recoveryCommand: RECOVERY, message: expect.stringContaining("shell isn't back") });
    expect(w.calls.some((call) => call.startsWith("send "))).toBe(false);
    expect(w.resumeRow()).toEqual(before);
  });

  it("direct: a pane that can't be held is not signalled, and the running Claude's proof is kept", async () => {
    const w = world({ shape: "direct_native", holdFails: true, storedByRotation: true });
    const before = w.resumeRow();
    expect(await planThenRun(w)).toMatchObject({ outcome: "not_started" });
    expect(w.calls.some((call) => call.startsWith("signal"))).toBe(false);
    expect(w.resumeRow()).toEqual(before);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, conversation: { proof: "rotation" } });
  });

  it("classic shell-backed: a pane shell in another folder than Claude is refused before any effect", async () => {
    const w = world({ cwd: { claude: "/work/sub", shell: "/work" } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "relaunch_unavailable",
      detail: { claudeCwd: "/work/sub", shellCwd: "/work" } });
    expect(effects(w.calls)).toEqual([]);
  });
});

describe("rig seat restart --keep-conversation, Claude: the hook and identity fence (#3766 slice 02)", () => {
  for (const shape of ["shell_backed", "direct_native"] as const) {
    it(`${shape}: fences the seat before the stop, and publishes the replacement with the fence required`, async () => {
      const w = world({ shape });
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
      expect(w.calls.some((call) => call.startsWith("retireArm "))).toBe(false);
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x", fingerprint: plan.fingerprint })).toMatchObject({ outcome: "restarted" });
      const retire = w.calls.indexOf(`retireArm ${w.node.id}`);
      expect(retire).toBeGreaterThanOrEqual(0);
      expect(retire).toBeLessThan(w.calls.findIndex((call) => call.startsWith("signal")));
      const sessions = new SessionRegistry(w.db);
      expect(sessions.launchFence(w.node.id)).toMatchObject({ state: "required", process: { pid: 300, startedAt: LATER } });
    });
  }

  for (const shape of ["shell_backed", "direct_native"] as const) {
    it(`${shape}: after a new occupant tenure (an account switch's relaunch), the replacement launches under the current one, the one its fence admits`, async () => {
      const w = world({ shape });
      const first = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
      // The seat's binding names no generation, and the pane's session environment still names the first tenure.
      const current = w.sessionRegistry.mintOccupantTenure(w.node.id, "initial").generationUuid;
      expect(current).not.toBe(first);
      expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
      const steps = shape === "shell_backed" ? ["build", "send"] : ["build", "verify"];
      expect(w.launchGenerations).toEqual(steps.map((step) => [step, current]));
      // The fence is read for the current tenure only (launchFence is null for another generation).
      expect(new SessionRegistry(w.db).launchFence(w.node.id)).toMatchObject({ state: "required", process: { pid: 300 } });
    });
  }

  it("a restart that stopped nothing puts the fence back: the seat is unfenced again, and the running Claude's proof is kept", async () => {
    const w = world({ ignoresSignals: true, storedByRotation: true });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "not_started" });
    expect(String(result.remainingStep ?? "")).not.toMatch(/stay fenced/);
    expect(new SessionRegistry(w.db).launchFence(w.node.id)).toBeNull();
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM seat_hook_bridge WHERE node_id = ?").get(w.node.id)).toEqual({ n: 0 });
  });

  it("a restart whose replacement couldn't be proven leaves the fence pending, and its remaining step says what that costs", async () => {
    const w = world({ launch: { ok: false, error: "not proven" } as HarnessLaunchResult });
    expect(await planThenRun(w)).toMatchObject({ outcome: "incomplete",
      remainingStep: expect.stringMatching(/Until OpenRig next launches Claude in this seat.*isn't recorded.*process-table read.*Relaunching the seat through OpenRig lifts it\./) });
    expect(new SessionRegistry(w.db).launchFence(w.node.id)).toMatchObject({ state: "pending", process: null });
  });
});

describe("rig seat restart --keep-conversation, Claude: requests and the journal", () => {
  it("a second request that waited while one ran is refused restart_in_progress, not run again", async () => {
    const w = world();
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    // A request records the journal position before the lease, then another restart runs first.
    const restarter = (w.service as any).claudeRestarter();
    const seen = restarter.latestStartedSeq(w.node.id);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x", fingerprint: plan.fingerprint })).toMatchObject({ outcome: "restarted" });
    const target = await (w.service as any).claudeInPlaceTarget((w.service as any).resolveSeat(SEAT), SEAT);
    const late = await restarter.execute(target, { reason: "x", operator: null, seenStartedSeq: seen, fingerprint: plan.fingerprint, restartAnyway: false });
    expect(late).toMatchObject({ ok: false, code: "restart_in_progress" });
    expect(w.events().filter((e) => e.type === "seat.restart_in_place_started")).toHaveLength(1);
  });

  // #4628: a start under this daemon with no result, while no restart of the seat runs in it, is a result that wasn't
  // recorded, not a restart in flight: it is reported as stale, not refused.
  it("a started restart with no result under this daemon, and none running, is reported as stale, not refused", async () => {
    const w = world();
    w.eventBus.persistWithinTransaction({ type: "seat.restart_in_place_started", runtime: "claude-code", rigId: w.node.rigId, nodeId: w.node.id,
      logicalId: "dev.claude", sessionName: SEAT, pane: "%1", paneShape: "shell_backed", oldPid: 200, oldStartedAt: LSTART, conversationId: TOKEN,
      fingerprint: "f", restartAnyway: false, reason: "x", operator: null } as never);
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(plan).toMatchObject({ ok: true, staleRestart: { oldPid: 200, pane: "%1", detail: expect.stringContaining("no restart of this seat is running in it") } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x", fingerprint: plan.fingerprint })).toMatchObject({ outcome: "restarted" });
  });

  it("a restart running in this daemon is in progress to --plan until it records its result (#4628)", async () => {
    const during: unknown[] = [];
    const w = world({ onSignal: async () => { during.push(await w.service.restartInPlace({ seatRef: SEAT, plan: true })); } });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    expect(during).toEqual([expect.objectContaining({ ok: false, code: "restart_in_progress" })]);
    const after = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(after).toMatchObject({ ok: true, lastRestart: { outcome: "restarted" } });
    expect(after).not.toHaveProperty("staleRestart");
  });

  // #4628, the issue's case: the finished event's write fails, so the journal keeps an unmatched start under this daemon.
  // The restart isn't running any more, so the seat can be planned and restarted again, its lost result reported.
  it("after a restart whose finished event couldn't be written, the seat isn't refused as in progress (#4628)", async () => {
    const w = world();
    const persist = w.eventBus.persistWithinTransaction.bind(w.eventBus);
    w.eventBus.persistWithinTransaction = ((event: { type: string }) => {
      if (event.type === "seat.restart_in_place_finished") throw new Error("injected write failure");
      return persist(event as never);
    }) as typeof w.eventBus.persistWithinTransaction;
    await expect(planThenRun(w)).rejects.toThrow("injected write failure");
    w.eventBus.persistWithinTransaction = persist;
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true,
      staleRestart: { detail: expect.stringContaining("no restart of this seat is running in it") } });
  });

  it("a Claude on the default config gets a recovery command with no config directory", async () => {
    const w = world({ shape: "direct_native", respawnFails: true, noConfigDir: true });
    expect(await planThenRun(w)).toMatchObject({ outcome: "incomplete", recoveryCommand: `'${CLAUDE}' --resume '${TOKEN}'` });
  });

  it("a respawn that fails after the stop is incomplete, with the pane held for recovery", async () => {
    const w = world({ shape: "direct_native", respawnFails: true });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "incomplete", paneHeld: { option: "remain-on-exit", value: "on" }, recoveryCommand: RECOVERY });
  });

  it("direct, under a shim: a chain that couldn't be read is checked whole again, so a surviving Claude is never resumed beside", async () => {
    // The shim exits; its Claude (101) keeps running. The chain's wait can't read the process table; the next read can.
    const w = world({ shape: "direct_native", shim: true, unreadableUntilPaneCheck: true });
    const result = await planThenRun(w);
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: "native_unknown", observedAfterStop: { pane: "present", process: "partial" },
      remainingStep: expect.stringMatching(/^Process 101 of the original Claude's chain still runs\./) });
    expect(result, "no resume offered while it runs").not.toHaveProperty("recoveryCommand");
    expect(w.calls.some((call) => call.startsWith("respawn "))).toBe(false);
  });

  it("a process table that can't be read after the stop is native_unknown, and nothing is resumed", async () => {
    const w = world({ unreadableAfterStop: true });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "native_unknown" });
    expect(result, "the original chain may still run: no resume offered").not.toHaveProperty("recoveryCommand");
    expect(w.calls.some((call) => call.startsWith("send "))).toBe(false);
  });

  it("an error before the stop (building the command) offers no recovery command: the original Claude still runs", async () => {
    const w = world({ buildThrows: true });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "native_unknown" });
    expect(result).not.toHaveProperty("recoveryCommand");
    expect(w.calls.some((call) => call.startsWith("signal "))).toBe(false);
  });
});

describe("rig seat restart --keep-conversation, Claude: conversation continuity", () => {
  it("accepts a rotation the replacement's own first hook recorded", async () => {
    const w = world({ hook: { token: ROTATED } });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted", conversation: { requested: TOKEN, observed: ROTATED, rotation: { from: TOKEN, to: ROTATED, proof: "process_bound" } } });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, conversation: { state: "rotated_with_proof", stored: ROTATED } });
  });

  it("an unrelated conversation id (a startup hook, not this resume) is never accepted", async () => {
    const w = world({ hook: { token: ROTATED, source: "startup" } });
    const result = await planThenRun(w);
    expect(result.outcome).not.toBe("restarted");
    expect(result).toMatchObject({ outcome: "native_unknown" });
  });

  it("a rotation recorded by another process than the replacement is never accepted", async () => {
    const w = world({ hook: { token: ROTATED, process: { pid: 999, startedAt: LATER } } });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "native_unknown" });
  });

  it("a stale rotation marker from the previous launch covers the old process only: the replacement resumes the stored conversation", async () => {
    const w = world({ storedByRotation: true });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ conversation: { requested: TOKEN, proof: "rotation" } });
    const result = await planThenRun(w);
    expect(result).toMatchObject({ outcome: "restarted", conversation: { observed: TOKEN, rotation: null } });
    expect(w.builds[0]!.resumeToken).toBe(TOKEN);
    // The restart's own launch marker replaced the old one: the old process's rotation no longer covers anything.
    const row = w.db.prepare("SELECT resume_launch_process FROM sessions WHERE id = ?").get(w.session.id) as { resume_launch_process: string };
    expect(JSON.parse(row.resume_launch_process)).toMatchObject({ token: TOKEN, pid: 300 });
  });

  // A crashed agent (killed, its pane back at a shell prompt): there is no Claude to restart, so the refusal says the agent
  // isn't running and names the commands that bring it back on its conversation: the snapshot launch would select filled
  // in, or, with none, the snapshot to take first. Same code.
  it.each([true, false])("an agent that exited to its shell is refused with what brings it back, before any effect (snapshot: %s)", async (withSnapshot) => {
    const w = world({ shape: "shell_backed", agentExited: true });
    let snapshotId = "";
    if (withSnapshot) {
      const rigRepo = new RigRepository(w.db);
      snapshotId = new SnapshotCapture({ db: w.db, rigRepo, sessionRegistry: w.sessionRegistry, eventBus: w.eventBus,
        snapshotRepo: new SnapshotRepository(w.db), checkpointStore: new CheckpointStore(w.db) }).captureSnapshot(w.node.rigId, "manual").id;
    }
    const result = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as { ok: false; code: string; message: string; guidance?: string };
    expect(result).toMatchObject({ ok: false, code: "resume_binding_unverified" });
    expect(result.message).toBe(`${SEAT}'s agent isn't running: its pane holds an idle shell, so there is no Claude process to restart. Nothing was stopped.`);
    // With or without a usable snapshot, a snapshot is taken now: one taken after the stop records the seat absent, and an
    // older one can hold an earlier conversation. The stop is re-checked just before, since a replacement could have started.
    expect(result.guidance).toBe("To bring it back on its conversation: run rig snapshot r now, while this seat is still recorded running, and use the id it prints: "
      + "that snapshot records the seat's current conversation (one taken after the stop records the seat absent, and an earlier one can hold an older conversation). "
      + `Just before the stop, check that rig seat status ${SEAT} still says its agent exited; if an agent is running there again, don't stop it. `
      + `Then rig seat stop ${SEAT} --reason "<why>", then rig launch r dev.claude --snapshot-id <that id> `
      + "(the stop closes the pane; the launch resumes the conversation that snapshot records where the seat's restore policy allows, or says what it would do instead).");
    expect(snapshotId === "" || !result.guidance!.includes(snapshotId)).toBe(true);
    // The machine the steps act on, when this daemon knows its id: a restart relayed from another machine names it.
    setSelfHostId("host-5e6f7a8b");
    try {
      const named = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as { guidance?: string };
      expect(named.guidance).toMatch(/^These steps act on the daemon they run on: run them on host-5e6f7a8b, where this seat is\. To bring it back/);
    } finally { setSelfHostId(null); }
    expect(effects(w.calls)).toEqual([]);
  });

  // A restore keeps a seat's earlier name, so a seat first adopted under a name with a space or a `;` can come back as a
  // launched seat and get these steps: every name in them is one shell word, and a safe name prints as it was.
  it("an exited agent's steps quote a rig or seat name the shell would split or run", async () => {
    const seat = "dev claude;x@my rig";
    const w = world({ shape: "shell_backed", agentExited: true, names: { rig: "my rig", seat } });
    const result = await w.service.restartInPlace({ seatRef: seat, plan: true }) as { ok: false; code: string; guidance?: string };
    expect(result).toMatchObject({ ok: false, code: "resume_binding_unverified" });
    expect(result.guidance).toContain("run rig snapshot 'my rig' now,");
    expect(result.guidance).toContain("check that rig seat status 'dev claude;x@my rig' still says");
    expect(result.guidance).toContain(`Then rig seat stop 'dev claude;x@my rig' --reason "<why>", then rig launch 'my rig' dev.claude --snapshot-id <that id> `);
    expect(effects(w.calls)).toEqual([]);
  });

  // A Claude suspended to its shell (Ctrl+Z) isn't an exited agent: `fg` resumes it, so the refusal doesn't say it's gone.
  it("a Claude suspended to its shell isn't called exited", async () => {
    const w = world({ shape: "shell_backed", agentSuspended: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as { ok: boolean; message?: string };
    expect(result.message ?? "").not.toContain("agent isn't running");
    // The generic refusal: no recovery steps for a seat whose agent is still there.
    expect(result).toMatchObject({ ok: false, code: "resume_binding_unverified" });
    expect((result as { guidance?: string }).guidance).toBeUndefined();
    expect(effects(w.calls)).toEqual([]);
  });

  it("a running process naming another conversation, with no rotation, is refused before any effect", async () => {
    const w = world({ runningToken: OLD });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "resume_binding_unverified" });
    expect(effects(w.calls)).toEqual([]);
  });

  it("--verify: a rotation recorded later for another process doesn't count for this restart's replacement", async () => {
    const w = world({ hook: { token: ROTATED } });
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted", conversation: { rotation: { to: ROTATED } } });
    // A later launch (process 400) recorded its own launch and rotation; this restart's replacement (300) isn't it.
    const later = JSON.stringify({ pid: 400, startedAt: "Mon Oct 12 22:00:00 2026" });
    w.db.prepare("UPDATE sessions SET resume_launch_process = ?, resume_rotated_process = ? WHERE id = ?")
      .run(JSON.stringify({ token: TOKEN, pid: 400, startedAt: "Mon Oct 12 22:00:00 2026" }), later, w.session.id);
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, conversation: { state: "unproven" } });
  });

  it("--verify: a replacement still running but no longer the pane's Claude (a background job, the shell in front) isn't verified", async () => {
    const w = world();
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, cutover: { state: "verified" } });
    // The same process (pid 300, its start time), now outside the pane's foreground: the shell holds the terminal.
    w.setRows([shellRow(100, 100), claudeRow(300, 100, ["--resume", TOKEN], LATER)]);
    const verified = await w.service.verifyRestartInPlace({ seatRef: SEAT });
    expect(verified).toMatchObject({ ok: true, cutover: { state: "not_in_pane" }, message: "The restart's evidence doesn't hold now; see each part." });
  });

  it("--verify: the replacement is checked as itself, by pid and start time, whatever its file is named ($XDG_DATA_HOME)", async () => {
    const w = world();
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    // dev-review2's probe: pid 300 keeps its start time and the pane's foreground; only its file reads as a native
    // install outside Claude's known layouts, named by its version.
    const xdg = "/home/u/.xdg-data/claude/versions/2.1.300";
    w.setRows(w.rows.map((r) => r.pid === 300 ? { ...r, executableName: "2.1.300", executablePath: xdg, command: r.command.replace(CLAUDE, xdg) } : r));
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, cutover: { state: "verified" } });
  });

  it("--verify: a reused pid (same number, another start time) is not the replacement", async () => {
    const w = world();
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, cutover: { state: "verified" }, conversation: { state: "same" } });
    w.setRows([shellRow(100, 300), claudeRow(300, 100, ["--resume", TOKEN], "Mon Oct 12 22:00:00 2026")]);
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, cutover: { state: "seat_restarted_since" } });
  });

  it("--verify is read-only: no event, session, binding or launch record changes, and nothing reaches the pane", async () => {
    const w = world();
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    const snapshot = () => JSON.stringify({ tables: ["events", "sessions", "bindings", "nodes"].map((table) => w.db.prepare(`SELECT * FROM ${table}`).all()),
      record: w.launchRecord(), calls: [...w.calls] });
    const before = snapshot();
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, cutover: { state: "verified" } });
    w.setRows([]);
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, cutover: { state: "unknown" } });
    expect(snapshot()).toBe(before);
  });

  it("--verify: a pane whose process couldn't be read is unknown, not not_in_pane", async () => {
    const w = world();
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    w.failPanePid();
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, cutover: { state: "unknown", detail: expect.stringContaining("pane's process couldn't be read") } });
  });

  it("--verify: a process table that couldn't be read is unknown, not a seat restarted since", async () => {
    const w = world();
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    w.setRows([]);
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true, cutover: { state: "unknown", detail: expect.stringContaining("couldn't be read") } });
  });
});

describe("rig seat restart --keep-conversation, Claude: a fleet run's inputs (#3766 fleet)", () => {
  /** A fleet run's restart of this seat: its plan's fingerprint, the run's handle and the idle check under the lease. */
  async function fleetRestart(w: ReturnType<typeof world>, idleCheck: () => Promise<{ idle: boolean; state: string; detail: string }>) {
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    return w.service.restartInPlace({ seatRef: SEAT, nodeId: w.node.id, reason: "fleet", fingerprint: plan.fingerprint,
      fleetRun: "fleet-20261205070000-abcdef", idleCheck }) as Promise<Record<string, any>>;
  }

  it("a pane that reads not idle under the lease is refused not_idle: nothing stopped, nothing journalled", async () => {
    const w = world();
    let asked = 0;
    const result = await fleetRestart(w, async () => { asked += 1; return { idle: false, state: "needs_input", detail: "a draft in the pane" }; });
    expect(asked).toBe(1);
    expect(result).toMatchObject({ ok: false, code: "not_idle", detail: { state: "needs_input" } });
    expect(result.message).toContain("nothing was stopped");
    expect(effects(w.calls)).toEqual([]);
    expect(w.builds).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it("an idle check that throws counts as not idle: refused not_idle, nothing stopped, nothing journalled", async () => {
    const w = world();
    const result = await fleetRestart(w, async () => { throw new Error("tmux went away"); });
    expect(result).toMatchObject({ ok: false, code: "not_idle", detail: { idle: false, state: "unknown", detail: "tmux went away" } });
    expect(effects(w.calls)).toEqual([]);
    expect(w.builds).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it("an idle pane restarts the seat; both events carry the run's handle, and the next plan's lastRestart names it", async () => {
    const w = world();
    const result = await fleetRestart(w, async () => ({ idle: true, state: "idle", detail: "idle" }));
    expect(result).toMatchObject({ ok: true, outcome: "restarted" });
    expect(effects(w.calls)[0]).toBe("signal 200 TERM");
    expect(w.events().map((e) => [e.type, e.fleetRun])).toEqual([
      ["seat.restart_in_place_started", "fleet-20261205070000-abcdef"], ["seat.restart_in_place_finished", "fleet-20261205070000-abcdef"]]);
    const next = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(next.lastRestart).toMatchObject({ outcome: "restarted", fleetRun: "fleet-20261205070000-abcdef" });
  });

  it("a single-seat restart's lastRestart names no run", async () => {
    const w = world();
    expect(await planThenRun(w)).toMatchObject({ outcome: "restarted" });
    const next = await w.service.restartInPlace({ seatRef: SEAT, plan: true }) as Record<string, any>;
    expect(next.lastRestart).toEqual({ outcome: "restarted", finishedAt: expect.any(String) });
  });

  // PR #4488 review: a fleet run verifies its own restart, not whichever restart of the seat finished last.
  it("--verify for a run checks that run's restart: another restart since is restart_superseded, not its evidence", async () => {
    const w = world();
    expect(await fleetRestart(w, async () => ({ idle: true, state: "idle", detail: "idle" }))).toMatchObject({ outcome: "restarted" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, fleetRun: "fleet-20261205070000-abcdef" })).toMatchObject({ ok: true });
    const other = await w.service.verifyRestartInPlace({ seatRef: SEAT, fleetRun: "fleet-20261205080000-123456" });
    expect(other).toMatchObject({ ok: false, code: "restart_superseded" });
    expect((other as { message: string }).message).toContain("fleet-20261205080000-123456");
    // A single-seat restart lands after the run's.
    const single = world();
    expect(await planThenRun(single)).toMatchObject({ outcome: "restarted" });
    expect(await single.service.verifyRestartInPlace({ seatRef: SEAT, fleetRun: "fleet-20261205070000-abcdef" })).toMatchObject({ ok: false, code: "restart_superseded" });
    expect(await single.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true });
  });

  // PR #4488 review (4811130830): a fleet run verifies the node it restarted. A name that now reaches another seat is
  // refused as the restart refuses it; a verify that names no node reads the name, as before.
  it("--verify for a node checks that node: a name that now reaches another seat is seat_name_shared, nothing read", async () => {
    const w = world();
    expect(await fleetRestart(w, async () => ({ idle: true, state: "idle", detail: "idle" }))).toMatchObject({ outcome: "restarted" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, nodeId: w.node.id, fleetRun: "fleet-20261205070000-abcdef" })).toMatchObject({ ok: true });
    const moved = await w.service.verifyRestartInPlace({ seatRef: SEAT, nodeId: "node-restarted-elsewhere", fleetRun: "fleet-20261205070000-abcdef" });
    expect(moved).toMatchObject({ ok: false, code: "seat_name_shared" });
    expect((moved as { message: string }).message).toMatch(new RegExp(`^"${SEAT}" now names the seat in rig .+ \\(${w.node.rigId}\\), not the one this restart was for; nothing was verified\\.$`));
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: true });
  });

  // dev-review2 on 55b786281: a node removed between the name's lookup and the target read is refused like the other
  // three for a verify by node; without a node it stays seat_not_found.
  it.each([true, false])("--verify whose node is gone by its target read: seat_name_shared when it names the node (by node: %s)", async (byNode) => {
    const w = world();
    expect(await fleetRestart(w, async () => ({ idle: true, state: "idle", detail: "idle" }))).toMatchObject({ outcome: "restarted" });
    const service = w.service as unknown as { inPlaceSeat: (...args: unknown[]) => Promise<unknown> };
    const read = service.inPlaceSeat.bind(w.service);
    vi.spyOn(service, "inPlaceSeat").mockImplementation(async (...args: unknown[]) => {
      new RigRepository(w.db).deleteNode(w.node.id);
      return read(...args);
    });
    const r = await w.service.verifyRestartInPlace({ seatRef: SEAT, fleetRun: "fleet-20261205070000-abcdef", ...(byNode ? { nodeId: w.node.id } : {}) });
    expect(r).toMatchObject(byNode
      ? { ok: false, code: "seat_name_shared", message: `"${SEAT}" no longer names the seat this restart was for, or any seat; nothing was verified.` }
      : { ok: false, code: "seat_not_found" });
  });
});
