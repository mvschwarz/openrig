// OPR.0.7.0.5 — in-place restart of one Codex seat: every gate and every outcome, driven through the
// public SeatLifecycleService surface against a fake tmux, process table, Codex launcher and OS reads.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { defaultTmuxFileOps, isStagedSendScriptPath, noticeLine, TmuxAdapter as RealTmuxAdapter } from "../src/adapters/tmux.js";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import type { SeatProcessLimitsNotice, SeatProcessLimitsReport, TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { HarnessLaunchResult, NodeBinding } from "../src/domain/runtime-adapter.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import type { InPlaceRestartIo, ProcessFacts } from "../src/domain/seat-restart-in-place.js";
import { accountLineNames, accountTextMark, darwinProcessFacts, defaultInPlaceRestartIo, linesAfterAnchor, observeAfterStop, parseEffectiveSettings, procCmdlineArgv, shellWords } from "../src/domain/seat-restart-in-place.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { CodexThreadIdResolver, type CodexThreadEvidence } from "../src/domain/codex-thread-id.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { seatAccountHome } from "../src/domain/seat-runtime-home.js";
import { ProviderServiceImpl } from "../src/domain/provider/provider-service-impl.js";
import { ProviderAccountRefsRepository } from "../src/domain/provider/provider-account-refs.js";
import { ProviderAccountAssignmentsRepository } from "../src/domain/provider/provider-account-assignments.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { buildCodexResumeDisplay, codexResumeDisplayNotes, CODEX_RESUME_VERSION_NOT_RECORDED } from "../src/domain/native-resume-probe.js";
import { codexMemberLaunch, validateCodexMemberPermissions } from "../src/domain/codex-member-permissions.js";
import { observeCodexSandbox, type AppliedLaunchObservation } from "../src/domain/permission-drift.js";

// No test here may read a real Codex home: the fake io answers every native-thread read. The real resolver is watched for
// the whole file, and any call fails the test that made it.
let realResolverReads: ReturnType<typeof vi.spyOn> | undefined;
beforeEach(() => {
  realResolverReads = vi.spyOn(CodexThreadIdResolver.prototype, "resolveWithReadability");
});
afterEach(() => {
  expect(realResolverReads!.mock.calls, "a test read a real Codex home").toEqual([]);
  realResolverReads!.mockRestore();
});

const LSTART = "Mon Oct 12 21:00:00 2026";
const LATER = "Mon Oct 12 21:05:00 2026";
const TOKEN = "019a0000-0000-7000-8000-000000000001";
const SEAT = "dev-codex@r";
const HOME = "/home/u/.codex";

type Shape = "shell_backed" | "direct_native";

interface WorldOptions {
  shape?: Shape;
  /** #3253: the seat has process limits (rig spec process_limits); "applied": its running pane is proven under them;
   *  "unknown": its readback failed. */
  processLimited?: boolean | "applied" | "unknown";
  /** #3253: what the seat's limit reads back as (overrides processLimited's), or "invalid": its stored value is unreadable.
   *  The adapter's own classifier (seatProcessLimitsNotApplied) turns it into the restart's warning. */
  processLimitsReadback?: SeatProcessLimitsReport | "invalid";
  /** #3253: the adapter's plan for a bare respawn (seatProcessLimitsKeepPlan), and the notice its respawn returns. */
  processLimitsKeep?: { keep: true } | { keep: false; notice: SeatProcessLimitsNotice };
  respawnProcessLimits?: SeatProcessLimitsNotice;
  /** Other warning lines the respawn returns (the adapter also returns its process-limits notice as a warning line). */
  respawnWarnings?: string[];
  runningArgs?: string;
  runningArgv?: string[];
  savedModel?: string | null;
  /** The seat's saved Codex profile (its spec's codex_config_profile). */
  savedProfile?: string;
  /** nodes.effort (authored) and nodes.effort_choice (rig seat set-effort). */
  savedEffort?: { authored?: string; choice?: string };
  /** Shell-backed only: the command line of a process between the pane shell and Codex (OpenRig's
   *  staged launch script, or something else). */
  between?: string;
  /** The OS's name for that process (ps ucomm); defaults to argv[0]'s basename. */
  betweenName?: string;
  activity?: ArbitratedSeatState | null;
  launch?: HarnessLaunchResult;
  codexIgnoresSignals?: boolean;
  /** The pane's own remain-on-exit value; "unreadable" makes the read fail. */
  remainOnExit?: string | null | "unreadable";
  threadId?: string;
  /** What the running Codex's own logs show, and whether the read met no detected incompleteness. */
  evidence?: CodexThreadEvidence;
  facts?: Partial<Record<number, ProcessFacts | null>>;
  /** auth.json's last modification time (ps lstart form, like LSTART and LATER); absent: no auth.json in the home. */
  authMtime?: string;
  identityFails?: boolean;
  rollout?: string | null;
  /** Printed in the pane after the restart (the operator's /status). */
  screen?: string;
  /** Already in the pane before the restart. */
  screenBefore?: string;
  /** How many of the pane's last lines are its visible screen; the rest is history (default 3). */
  screenRows?: number;
  /** History as the restart's history-only capture read it, when the pane moved before the whole-pane capture. */
  historyCapture?: string;
  throwAt?: "signalPid" | "sendResumeCommand" | "readProcessAfter" | "signalPaneProcess" | "respawnPane" | "verifyResumeInPane" | "restorePaneOption";
  daemonStartedAt?: Date;
  /** Awaited as the restart signals Codex: the restart is under way (#4628). */
  onSignal?: () => Promise<void>;
  /** Only post-relaunch process observations; preflight and stop retain the existing table. */
  replacementRows?: (read: number, rows: NativeProcessRow[]) => NativeProcessRow[];
  replacementTiming?: { pollMs: number; timeoutMs: number };
  afterReplacementYield?: (ms: number) => void | Promise<void>;
  /** The pane hold fails: the remain-on-exit write errors, or it doesn't read back as on. */
  holdFails?: "write" | "readback";
  /** The pane disappears when its process is signalled, and tmux doesn't report it dead (review-r2's case). */
  paneVanishes?: boolean;
  /** Persisted nodes.launch_wrapper selection for the seat. */
  launchWrapper?: string[];
  /** Build the resume command through the production CodexRuntimeAdapter (and SeatLaunchEnvironment when "env"). */
  realResumeBuilder?: "env" | "without_env";
  /** A real Codex home: the running Codex and its session run on it, and the real resume builder brings that home's
   *  config.toml to OpenRig's managed hooks block whenever it builds a restart's command (never a preview's). */
  codexConfigHome?: string;
  /** The Codex version the real builder reads with codexConfigHome; 0.155.1 when unset. */
  codexVersion?: string;
  /** Executables placed on the daemon launch PATH when realResumeBuilder === "env". */
  wrapperEnvBins?: string[];
  /** The seat's own account home (nodes.account_home), which the real launch environment reads as production does. */
  accountHome?: string;
  /** Shell-backed root shell process name (default "bash"). */
  rootShell?: string;
  /** tmux default-shell returned by getDefaultShell() (default "/bin/bash"; "omitted" removes the method). */
  defaultShell?: string | null | "omitted";
  /** Initial foreground command returned by getPaneCommand before stop (default "codex"). */
  paneCommandBefore?: string;
  /** #3385: the launcher's openrig-core upgrade step, recorded in `calls`; its answer is why the upgrade still waits. */
  upgrade?: (nodeId: string, home: string) => Promise<string | undefined>;
  /** #5016: the launch facts the fake resume builder returns with its command, as the Codex adapter's builder does. */
  appliedLaunch?: AppliedLaunchObservation;
}

const dbs: Database.Database[] = [];
const tmpDirs: string[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function shellRow(pid: number, tpgid: number, shell = "bash"): NativeProcessRow {
  return { pid, ppid: 1, pgid: pid, tpgid, executableName: shell, command: `-${shell}`, startedAt: LSTART };
}
function codexRow(pid: number, ppid: number, args: string, startedAt = LSTART, pgid = pid, argv?: string[]): NativeProcessRow {
  return { pid, ppid, pgid, tpgid: pgid, executableName: "codex", command: `/usr/local/bin/codex ${args}`,
    argv: argv ?? ["/usr/local/bin/codex", ...args.split(" ")], startedAt };
}
function facts(over: Partial<ProcessFacts> = {}): ProcessFacts {
  return { cwd: "/work", exe: "/usr/local/bin/codex", env: { CODEX_HOME: HOME }, ...over };
}

function world(options: WorldOptions = {}) {
  const shape = options.shape ?? "shell_backed";
  const db = createFullTestDb();
  dbs.push(db);
  const rigRepo = new RigRepository(db);
  const sessionRegistry = new SessionRegistry(db);
  const eventBus = new EventBus(db);
  const rig = rigRepo.createRig("r");
  const node = rigRepo.addNode(rig.id, "dev.codex", {
    runtime: "codex",
    cwd: "/work",
    ...(options.savedModel !== null ? { model: options.savedModel ?? "gpt-5.5" } : {}),
    ...(options.launchWrapper ? { launchWrapper: options.launchWrapper } : {}),
    ...(options.savedProfile ? { codexConfigProfile: options.savedProfile } : {}),
  });
  if (options.accountHome !== undefined) db.prepare("UPDATE nodes SET account_home = ? WHERE id = ?").run(options.accountHome, node.id);
  if (options.savedEffort?.authored) rigRepo.setNodeEffort(node.id, options.savedEffort.authored);
  if (options.savedEffort?.choice) rigRepo.setNodeEffortChoice(node.id, options.savedEffort.choice);
  const session = sessionRegistry.registerSession(node.id, SEAT);
  sessionRegistry.updateStatus(session.id, "running");
  sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: SEAT, tmuxPane: "%1" });
  sessionRegistry.updateResumeToken(session.id, "codex_id", TOKEN, "scrape");

  const rootShell = options.rootShell ?? "bash";
  const runningArgs = options.runningArgs
    ?? `-m gpt-5.5 -s workspace-write${options.realResumeBuilder ? " -c check_for_update_on_startup=false" : ""} resume ${TOKEN}`;
  let rows: NativeProcessRow[] = shape === "shell_backed"
    ? options.between
      ? [shellRow(100, 150, rootShell), { pid: 150, ppid: 100, pgid: 150, tpgid: 150, executableName: options.betweenName ?? options.between.split(" ")[0]!.split("/").pop()!, command: options.between, startedAt: LSTART },
        codexRow(200, 150, runningArgs, LSTART, 150, options.runningArgv)]
      : [shellRow(100, 200, rootShell), codexRow(200, 100, runningArgs, LSTART, 200, options.runningArgv)]
    : [codexRow(100, 1, runningArgs, LSTART, 100, options.runningArgv)];
  let paneCommand = options.paneCommandBefore ?? "codex";
  let dead = false;
  let paneGone = false;
  let remainOnExit: string | null = options.remainOnExit === "unreadable" ? null : options.remainOnExit ?? null;
  const calls: string[] = [];
  const paneLines: string[] = (options.screenBefore ?? "").split("\n").filter(Boolean);
  let relaunched = false;
  const respawnOpts: Array<Record<string, unknown> | undefined> = [];
  let replacementReads = 0;
  const replacementYields: number[] = [];
  let thrown = false;
  const maybeThrow = (at: WorldOptions["throwAt"]) => {
    if (options.throwAt === at && !thrown) { thrown = true; throw new Error(`injected failure at ${at}`); }
  };

  const relaunch = (startedAt = LATER) => {
    const replacement = shape === "shell_backed"
      ? codexRow(300, 100, runningArgs, startedAt, 300, options.runningArgv)
      : codexRow(300, 1, runningArgs, startedAt, 300, options.runningArgv);
    rows = shape === "shell_backed" ? [shellRow(100, 300, rootShell), replacement] : [replacement];
    relaunched = true;
    paneCommand = "codex";
    dead = false;
  };

  // #3253: the real adapter classifies what the seat's limit reads back as; only the readback itself is synthetic.
  const limitsAdapter = new RealTmuxAdapter(async () => "", defaultTmuxFileOps(), async () => "");
  const readback = options.processLimitsReadback ?? (options.processLimited === "applied" ? { state: "applied" as const }
    : options.processLimited === "unknown" ? { state: "unknown" as const, reason: "cgroup unreadable" }
      : { state: "not_applied" as const, reason: "the seat's process is not in a seat scope" });
  limitsAdapter.seatProcessLimits = () => {
    if (readback === "invalid") throw new Error("the stored process_limits can't be read");
    return { tasksMax: 256 };
  };
  if (readback !== "invalid") vi.spyOn(limitsAdapter, "readSeatProcessLimits").mockResolvedValue({ requested: { tasksMax: 256 }, ...readback });
  const tmux = {
    ...(options.processLimited || options.processLimitsReadback ? {
      seatProcessLimitsSet: limitsAdapter.seatProcessLimitsSet.bind(limitsAdapter),
      seatProcessLimitsNotApplied: limitsAdapter.seatProcessLimitsNotApplied.bind(limitsAdapter) } : {}),
    ...(options.processLimitsKeep ? { seatProcessLimitsKeepPlan: async () => options.processLimitsKeep! } : {}),
    probeSession: async () => (paneGone ? { state: "absent" as const } : { state: "present" as const }),
    listPanes: async () => (paneGone ? [] : [{ id: "%1", index: 0, cwd: "/work", width: 80, height: 24, active: true }]),
    getPanePid: async () => (shape === "shell_backed" ? 100 : rows[0]?.pid ?? null),
    getPaneCommand: async () => paneCommand,
    ...(options.defaultShell === "omitted"
      ? {}
      : { getDefaultShell: async () => (options.defaultShell === undefined ? "/bin/bash" : options.defaultShell) }),
    getSessionEnv: async (_s: string, key: string) =>
      key === "CODEX_HOME" ? options.codexConfigHome ?? HOME
      : options.realResumeBuilder === "env" && key === "OPENRIG_NODE_ID" ? node.id
      : options.realResumeBuilder === "env" && key === "OPENRIG_SESSION_NAME" ? SEAT
      : options.realResumeBuilder === "env" && key === "OPENRIG_RUNTIME" ? "codex"
      : undefined,
    signalPid: async (pid: number, signal: string): Promise<TmuxResult> => {
      calls.push(`signalPid ${pid} ${signal}`);
      await options.onSignal?.();
      maybeThrow("signalPid");
      // The launch script ends with Codex, so its sh exits too.
      if (!options.codexIgnoresSignals) { rows = rows.filter((row) => row.executableName !== "codex" && row.pid !== 150); paneCommand = rootShell; }
      return { ok: true };
    },
    signalPaneProcess: async (_pane: string, signal: string): Promise<TmuxResult> => {
      calls.push(`signalPaneProcess ${signal}`);
      maybeThrow("signalPaneProcess");
      if (!options.codexIgnoresSignals) {
        // Other processes keep running: an empty table would mean the process list couldn't be read.
        rows = options.paneVanishes ? [{ ...shellRow(900, 900), command: "sshd" }] : [];
        if (options.paneVanishes) paneGone = true; else dead = true;
      }
      return { ok: true };
    },
    isPaneDead: async () => dead,
    setRemainOnExit: async (_pane: string, on: boolean): Promise<TmuxResult> => {
      calls.push(`remain-on-exit ${on ? "on" : "off"}`);
      if (options.holdFails === "write") return { ok: false, code: "unknown", message: "injected write failure" } as TmuxResult;
      if (options.holdFails !== "readback") remainOnExit = on ? "on" : "off";
      return { ok: true };
    },
    getPaneLocalOption: async () => (options.remainOnExit === "unreadable" ? undefined : remainOnExit),
    restorePaneOption: async (_pane: string, _option: string, value: string | null): Promise<TmuxResult> => {
      calls.push(`restore remain-on-exit ${value}`); maybeThrow("restorePaneOption"); remainOnExit = value; return { ok: true };
    },
    respawnPane: async (_pane: string, command?: string, opts?: Record<string, unknown>): Promise<TmuxResult> => {
      calls.push(`respawn ${command}`); respawnOpts.push(opts); maybeThrow("respawnPane"); relaunch();
      // As the adapter does: a respawn's process-limits notice comes both as processLimits and as a warning line.
      const warnings = [...(options.respawnWarnings ?? []),
        ...(options.respawnProcessLimits ? [noticeLine(options.respawnProcessLimits)] : [])];
      return { ok: true, ...(warnings.length ? { warnings } : {}),
        ...(options.respawnProcessLimits ? { processLimits: options.respawnProcessLimits } : {}) };
    },
    capturePaneHistory: async () => paneLines.join("\n"),
    capturePaneHistoryParts: async () => {
      const history = paneLines.slice(0, Math.max(0, paneLines.length - (options.screenRows ?? 3)));
      return { history: options.historyCapture ?? history.join("\n"), all: paneLines.join("\n") };
    },
  } as unknown as TmuxAdapter;

  const launches: Array<{ command: string; resumeToken: string }> = [];
  /** The Codex home each resume proof was asked to read. */
  const proofHomes: Array<string | undefined> = [];
  /** The built commands the operation reported as dispatched (resumeCommandDispatched). */
  const dispatched: string[] = [];
  const builds: Array<{ running?: unknown; launchWrapper?: string[]; launchShell?: string }> = [];
  /** Whether each resume command was built as a preview (one that may not write the Codex config). */
  const previews: boolean[] = [];
  /** The occupant generation each build was given (the binding's launchGeneration). */
  const launchGenerations: Array<string | undefined> = [];
  const wrapperEnv = options.realResumeBuilder === "env"
    ? (() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-inplace-wrapper-"));
        tmpDirs.push(root);
        const binDir = path.join(root, "bin");
        const openrigHome = path.join(root, "openrig-home");
        fs.mkdirSync(binDir, { recursive: true });
        fs.mkdirSync(openrigHome, { recursive: true });
        for (const name of options.wrapperEnvBins ?? ["codex", "rig", "mtn"]) {
          const binPath = path.join(binDir, name);
          fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        }
        return { binDir, openrigHome };
      })()
    : undefined;
  const seatLaunchEnvironment = wrapperEnv
    ? new SeatLaunchEnvironment(
        tmux,
        { PATH: wrapperEnv.binDir, OPENRIG_HOME: wrapperEnv.openrigHome },
        "/work",
        path.join(wrapperEnv.binDir, "rig"),
        HOME,
        // The seat's own account home, as production's resolver reads it (startup.ts).
        (nodeId: string, runtime: string) => seatAccountHome(db, nodeId, runtime),
      )
    : undefined;
  const configHome = options.codexConfigHome;
  const realBuilder = configHome
    ? new CodexRuntimeAdapter({
        tmux,
        fsOps: { homedir: os.tmpdir(), readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c),
          exists: fs.existsSync, mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); } },
        codexHome: configHome, activityRelayPath: path.join(configHome, "activity-relay.cjs"),
        // Fixture-local, so the machine's own /etc/codex (a managed config naming a plugin, say) can't change the outcome.
        codexSystemConfigDir: path.join(path.dirname(configHome), "codex-system"),
        resolveManagedConfigSettings: async () => ({ enabled: true, codexVersion: options.codexVersion ?? "0.155.1" }),
      })
    : options.realResumeBuilder
    ? new CodexRuntimeAdapter({
        tmux,
        fsOps: { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {} },
        ...(seatLaunchEnvironment ? { seatLaunchEnvironment } : {}),
      })
    : null;
  const codex = {
    runtime: "codex",
    async buildResumeCommand(binding: NodeBinding, opts: { resumeToken: string; running?: { networkOverride: boolean; daemonOptOut: boolean; addDirs: string[] }; launchShell?: string; preview?: boolean }) {
      previews.push(opts.preview === true);
      launchGenerations.push(binding.launchGeneration);
      builds.push({
        running: opts.running,
        ...(binding.launchWrapper ? { launchWrapper: binding.launchWrapper } : {}),
        ...(opts.launchShell !== undefined ? { launchShell: opts.launchShell } : {}),
      });
      if (realBuilder) {
        return realBuilder.buildResumeCommand(binding, {
          name: SEAT,
          resumeToken: opts.resumeToken,
          running: opts.running,
          ...(opts.launchShell !== undefined ? { launchShell: opts.launchShell } : {}),
          ...(opts.preview ? { preview: true } : {}),
        });
      }
      const running = opts.running;
      const core = `codex${running?.daemonOptOut ? " --no-daemon" : ""}${binding.model ? ` -m '${binding.model}'` : ""}`
        + `${binding.effort ? ` -c 'model_reasoning_effort="${binding.effort}"'` : ""} -s workspace-write`
        + `${running?.networkOverride ? " -c 'sandbox_workspace_write.network_access=true'" : ""} resume`
        + `${(running?.addDirs ?? []).map((dir) => ` --add-dir '${dir}'`).join("")} '${opts.resumeToken}'`;
      return { ok: true as const, core, command: `env CODEX_HOME='${HOME}' ${core}`, ...(options.appliedLaunch ? { appliedLaunch: options.appliedLaunch } : {}) };
    },
    async sendResumeCommand(_session: string, command: string, resumeToken: string, _nodeId?: string, home?: string): Promise<HarnessLaunchResult> {
      launches.push({ command, resumeToken });
      proofHomes.push(home);
      maybeThrow("sendResumeCommand");
      const result = options.launch ?? { ok: true, resumeToken, resumeType: "codex_id" };
      if (result.ok && !options.identityFails) relaunch();
      return result;
    },
    async verifyResumeInPane(_session?: string, _token?: string, _nodeId?: string, home?: string): Promise<HarnessLaunchResult> {
      calls.push("verifyResumeInPane");
      proofHomes.push(home);
      maybeThrow("verifyResumeInPane");
      return options.launch ?? { ok: true };
    },
    resumeCommandDispatched(command: string): void {
      dispatched.push(command);
    },
    ...(options.upgrade ? {
      async upgradeCorePluginForResume(nodeId: string, home: string): Promise<string | undefined> {
        calls.push(`upgrade ${nodeId === node.id ? "this seat" : nodeId} ${home}; codex ${rows.some((row) => row.executableName === "codex") ? "running" : "stopped"}; resumes ${launches.length}`);
        return options.upgrade!(nodeId, home);
      },
    } : {}),
  };

  const io: Partial<InPlaceRestartIo> = {
    readProcess: async (pid) => {
      if (relaunched) maybeThrow("readProcessAfter");
      return options.facts && pid in options.facts ? options.facts[pid] ?? null : facts(options.codexConfigHome ? { env: { CODEX_HOME: options.codexConfigHome } } : {});
    },
    readThreadId: async (pid) => (pid === 200 ? options.threadId : undefined),
    // Always answered here, never by the real reader. With no evidence given, the fake readThreadId's answer, as a read
    // that wasn't complete: it can't produce the conflict refusal, only a "not established" note.
    readThreadEvidence: async (pid: number): Promise<CodexThreadEvidence> => {
      if (options.evidence) return pid === 200 ? options.evidence : { reason: "no_log_row", fullyReadable: true };
      const thread = pid === 200 ? options.threadId : undefined;
      return { ...(thread ? { thread } : { reason: "no_log_row" as const }), fullyReadable: false, incomplete: "discovery" };
    },
    readCredentialStore: () => "file",
    statAuthFile: () => (options.authMtime ? { mtimeMs: Date.parse(options.authMtime) } : null),
    findRollout: () => (options.rollout === undefined ? null : "/rollout.jsonl"),
    readRolloutTail: () => options.rollout ?? null,
  };

  const service = new SeatLifecycleService({
    db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux,
    runtimeAdapters: { codex: codex as never },
    listProcesses: () => {
      if (relaunched) {
        replacementReads++;
        if (options.replacementRows) return options.replacementRows(replacementReads, rows);
      }
      return options.identityFails && rows.some((row) => row.pid === 300) ? [] : rows;
    },
    activityOracle: { declareOccupantSwap: () => {}, getSeatState: () => options.activity ?? null },
    inPlaceRestartIo: io,
    inPlaceRestartTiming: { pollMs: 1, timeoutMs: 2, ...options.replacementTiming, sleep: async ms => {
      if (relaunched) {
        replacementYields.push(ms);
        await options.afterReplacementYield?.(ms);
      }
    } },
    inPlaceRestartDaemonStartedAt: options.daemonStartedAt ?? new Date("2000-01-01T00:00:00Z"),
  });
  const events = () => (db.prepare("SELECT type, payload FROM events WHERE type LIKE 'seat.restart_in_place%' ORDER BY seq").all() as Array<{ type: string; payload: string }>)
    .map((row) => ({ type: row.type, ...JSON.parse(row.payload) }));
  return { db, eventBus, service, node, session, calls, launches, dispatched, proofHomes, builds, previews, launchGenerations, events, sessionRegistry, tmux, respawnOpts,
    wrapperBinDir: wrapperEnv?.binDir,
    replacementYields, get replacementReads() { return replacementReads; }, get relaunched() { return relaunched; },
    setRows: (next: NativeProcessRow[]) => { rows = next; },
    print: (text: string) => { paneLines.push(...text.split("\n").filter(Boolean)); },
    /** tmux dropping the oldest history lines once the history is full. */
    trim: (count: number) => { paneLines.splice(0, count); },
    /** A redraw clearing the screen's last rows. */
    erase: (count: number) => { paneLines.splice(paneLines.length - count, count); } };
}

function state(activity: string, needs = 0): ArbitratedSeatState {
  return { seatNodeId: "n", activity: activity as never, needsInput: { count: needs, reason: needs ? "approval prompt" : null },
    needsInputEvidence: null, decidedBy: "hook" as never, seq: 1, changedAt: LSTART, rungs: [], lastSwap: null };
}

describe("rig seat restart --keep-conversation: gates before any signal", () => {
  it("plan builds its resume command as a preview, which leaves the Codex config alone; the restart itself doesn't", async () => {
    const w = world({});
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true });
    expect(w.previews).toEqual([true]);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: true });
    expect(w.previews).toEqual([true, false]);
  });

  // PR #4488 review: a seat the fleet planned as Claude Code may be a Codex seat by its turn. A fleet request is for a
  // Claude seat only: it's refused before either restart path, never run as a Codex restart.
  it("#3766 fleet: a fleet request that reaches a Codex seat is refused before any restart path; a single-seat request isn't", async () => {
    const w = world({});
    let asked = 0;
    const fleet = await w.service.restartInPlace({ seatRef: SEAT, nodeId: w.node.id, reason: "fleet", fingerprint: "f",
      fleetRun: "fleet-20261205070000-abcdef", idleCheck: async () => { asked += 1; return { idle: true, state: "idle", detail: "idle" }; } });
    expect(fleet).toMatchObject({ ok: false, code: "not_claude" });
    expect((fleet as { message: string }).message).toContain("nothing was restarted");
    expect(asked).toBe(0);
    expect(w.calls).toEqual([]);
    expect(w.previews).toEqual([]);
    expect(w.events()).toEqual([]);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: true });
  });

  it("after a new occupant tenure (a handover), the plan and the relaunch are built for the current occupant, whatever the session env names", async () => {
    const w = world({});
    const first = w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid;
    // A handover mints the successor's tenure (its write of it to the session env, #4225, is best-effort).
    const current = w.sessionRegistry.mintOccupantTenure(w.node.id, "handover").generationUuid;
    expect(current).not.toBe(first);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: true });
    expect(w.launchGenerations).toEqual([current, current]);
  });

  it("an unreadable occupant ledger doesn't stop the restart: the relaunch is built as before, with no generation of its own", async () => {
    const w = world({});
    w.sessionRegistry.currentOccupantTenure = () => { throw new Error("no such table: occupant_tenures"); };
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: true });
    expect(w.launchGenerations).toEqual([undefined, undefined]);
  });

  it("plan reports activity, child processes and settings, and changes nothing", async () => {
    const w = world({ activity: state("working") });
    w.setRows([shellRow(100, 200), codexRow(200, 100, `-m gpt-5.5 -s workspace-write resume ${TOKEN}`),
      { pid: 210, ppid: 200, pgid: 210, tpgid: 200, executableName: "node", command: "node mcp-server.js --token=x", startedAt: LSTART }]);
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({
      ok: true, planOnly: true, paneShape: "shell_backed", conversationId: TOKEN, conversationProof: "argv",
      activity: { state: "working" }, childProcesses: [{ pid: 210, name: "node" }],
      settings: { effective: { model: "gpt-5.5", sandbox: "workspace-write" }, saved: { model: "gpt-5.5" } },
      codexHome: HOME,
    });
    expect(JSON.stringify(plan)).not.toContain("--token=x"); // argv of children is never reported
    expect(w.calls).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it.each([null, undefined, [], ["codex", "resume", TOKEN, "bad\0argument"], ["node", "resume", TOKEN]])(
    "refuses plan and execution before provider input or stop when exact Codex argv is unusable: %j", async argv => {
      const w = world({ threadId: TOKEN });
      w.setRows([shellRow(100, 200), { ...codexRow(200, 100, `-m gpt-5.5 -s workspace-write resume ${TOKEN}`, LSTART, 200), argv }]);
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "resume_binding_unverified" });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: false, code: "resume_binding_unverified" });
      expect(w.builds).toEqual([]);
      expect(w.calls).toEqual([]);
      expect(w.events()).toEqual([]);
    });

  it("refuses a readable Codex child below an opaque launcher before changing the seat", async () => {
    const w = world({ threadId: TOKEN });
    w.setRows([shellRow(100, 200), { ...codexRow(150, 100, "-m configured-model", LSTART, 200), argv: null },
      codexRow(200, 150, `-m gpt-5.5 -s workspace-write resume ${TOKEN}`, LSTART, 200)]);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" }))
      .toMatchObject({ ok: false, code: "resume_binding_unverified" });
    expect(w.builds).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it("mid-turn and needs-input are reported, never refused", async () => {
    const working = await world({ activity: state("working") }).service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(working).toMatchObject({ ok: true, outcome: "restarted_account_unverified", activity: { state: "working" } });
    const waiting = await world({ activity: state("idle-at-prompt", 1) }).service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(waiting).toMatchObject({ ok: true, activity: { state: "needs_input", needsInput: 1 } });
    const unknown = await world({ activity: null }).service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(unknown).toMatchObject({ ok: true, activity: { state: "unknown" } });
  });

  it("refuses a pending set-model riding along: effective settings must equal the relaunch", async () => {
    const w = world({ savedModel: "gpt-5.6" });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(result).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["model"] } });
    expect(w.calls).toEqual([]);
  });

  it("applies the seat's saved effort as the one setting it changes (OPR.0.7.0.7)", async () => {
    const chosen = world({ savedEffort: { authored: "medium", choice: "high" }, runningArgs: `-m gpt-5.5 -c model_reasoning_effort="medium" -s workspace-write resume ${TOKEN}` });
    const plan = await chosen.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: true, settings: { saved: { effort: "high" }, effort: { running: "medium", relaunch: "high", changes: true } } });
    expect((plan as { settings: { note: string } }).settings.note).toContain("except effort");
    const done = await chosen.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(done).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(chosen.launches[0]!.command).toContain(`-c 'model_reasoning_effort="high"'`);
    expect((plan as { settings: { effort: { source: string } } }).settings.effort.source).toBe("seat_choice");
    const same = world({ savedEffort: { choice: "high" }, runningArgs: `-m gpt-5.5 -c model_reasoning_effort="high" -s workspace-write resume ${TOKEN}` });
    expect(await same.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, settings: { effort: { running: "high", relaunch: "high", changes: false } } });
  });

  it("with no saved effort choice (never set, or cleared), an effort difference still refuses as settings_drift", async () => {
    const running = `-m gpt-5.5 -c model_reasoning_effort="high" -s workspace-write resume ${TOKEN}`;
    // Never set, authored medium: relaunching would send medium in place of the running high.
    const authored = world({ savedEffort: { authored: "medium" }, runningArgs: running });
    const a = await authored.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(a).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["effort"] } });
    expect((a as { guidance: string }).guidance).toContain("no saved effort choice (never set, or cleared)");
    expect(authored.calls).toEqual([]);
    // Never set, no authored value: relaunching would send no flag in place of high.
    const none = world({ runningArgs: running });
    expect(await none.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["effort"] } });
    // Cleared after a choice: the same refusal; clearing doesn't apply anything in place.
    const cleared = world({ savedEffort: { authored: "medium", choice: "low" }, runningArgs: running });
    cleared.db.prepare("UPDATE nodes SET effort_choice = NULL WHERE id = ?").run(cleared.node.id);
    expect(await cleared.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["effort"] } });
    expect(cleared.calls).toEqual([]);
    // No difference without a choice: no refusal, and the note says effort is kept.
    const same = world({ savedEffort: { authored: "high" }, runningArgs: running });
    const kept = await same.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(kept).toMatchObject({ ok: true, settings: { effort: { running: "high", relaunch: "high", changes: false, source: "authored" } } });
    expect((kept as { settings: { note: string } }).settings.note).toContain("effort included");
  });

  it("doesn't refuse a changed developer_instructions override, and reports that it is not preserved", async () => {
    // The running Codex started with earlier guidance; this in-place relaunch does not rebuild it.
    const earlier = `-m gpt-5.5 -c developer_instructions="earlier-openrig-guidance" -s workspace-write resume ${TOKEN}`;
    const w = world({ runningArgs: earlier });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: true });
    expect((plan as { settings: { note: string } }).settings.note)
      .toContain("The observed developer_instructions command-line override changes on restart");
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "adopt the new openrig-core" }))
      .toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    // A setting someone chose still refuses beside it, and the guidance isn't named.
    expect(await world({ savedModel: "gpt-5.6", runningArgs: earlier }).service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["model"] } });
    // So does any other config override.
    expect(await world({ runningArgs: `-m gpt-5.5 -c tools.web_search=true -s workspace-write resume ${TOKEN}` }).service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["config tools.web_search"] } });
    // Unchanged guidance adds nothing to the note.
    const same = await world().service.restartInPlace({ seatRef: SEAT, plan: true });
    expect((same as { settings: { note: string } }).settings.note).not.toContain("developer_instructions");
  });

  it.each(["earlier-openrig-guidance", "person-chosen-guidance"])("reports the observed %s override changing through the real resume builder", async (value) => {
    const w = world({ realResumeBuilder: "without_env",
      runningArgv: ["/usr/local/bin/codex", "-m", "gpt-5.5", "-s", "workspace-write", "-c", "check_for_update_on_startup=false",
        "-c", `developer_instructions=${JSON.stringify(value)}`, "resume", TOKEN] });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: true });
    const restarted = await w.service.restartInPlace({ seatRef: SEAT, reason: "adopt the updated installation" });
    expect(restarted).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect((restarted as { settings: { note: string } }).settings.note).toBe((plan as { settings: { note: string } }).settings.note);
    expect(w.launches).toHaveLength(1);
    expect(w.launches[0]!.command).not.toContain("developer_instructions");
    expect(w.launches[0]!.resumeToken).toBe(TOKEN);
    expect((plan as { settings: { note: string } }).settings.note).toContain("The observed developer_instructions command-line override changes on restart");
    expect((plan as { settings: { note: string } }).settings.note).not.toContain("resume carries the current guidance");
  });

  it.each(["developer_instructions_extra", "prefix_developer_instructions", "developer_instructions.nested"])("still compares the distinct config key %s", async (key) => {
    const w = world({ runningArgv: ["/usr/local/bin/codex", "-m", "gpt-5.5", "-s", "workspace-write",
      "-c", 'developer_instructions="earlier-openrig-guidance"', "-c", `${key}="keep-me"`, "resume", TOKEN] });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ ok: false, code: "settings_drift", detail: { differs: [`config ${key}`] } });
    expect(w.launches).toEqual([]);
  });

  it("refuses drift in home and cwd, naming each", async () => {
    const home = world({ facts: { 200: facts({ env: { CODEX_HOME: "/other/.codex" } }), 100: facts() } });
    expect(await home.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ code: "settings_drift", detail: { differs: ["codex home"] } });
    const cwd = world({ facts: { 200: facts(), 100: facts({ cwd: "/elsewhere" }) } });
    expect(await cwd.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ code: "settings_drift", detail: { differs: ["cwd"] } });
  });

  it("accepts a Codex launched through OpenRig's staged launch script, and only that script, between shell and Codex", async () => {
    const staged = "/bin/sh /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt";
    const w = world({ between: staged });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, paneShape: "shell_backed" });
    // macOS (measured on Build): /bin/sh is a shim that runs bash, so ps names the process bash.
    const mac = world({ between: "/bin/sh /var/folders/7x/abc123/T/openrig-tmux-send-4242-5b249a92-40d6-40c4-b424-57b3b6980529.txt", betweenName: "bash" });
    expect(await mac.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, paneShape: "shell_backed" });
    // The real generator's names are what the matcher accepts.
    const generated = defaultTmuxFileOps().tmpName();
    expect(isStagedSendScriptPath(generated), generated).toBe(true);
    const done = await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" });
    expect(done).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "shell_backed" });
    expect(w.calls).toContain("signalPid 200 TERM");
    for (const other of [
      "/bin/sh /home/u/run-codex.sh",
      "/bin/sh /tmp/openrig-tmux-send-1.txt",
      "/bin/sh -c /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt",
      "/usr/bin/script -q /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt",
      "/bin/sh tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt",
      "/bin/sh /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt extra",
      "/bin/bash /tmp/openrig-tmux-send-1128548-5b249a92-40d6-40c4-b424-57b3b6980529.txt",
    ]) {
      const refused = world({ between: other });
      expect(await refused.service.restartInPlace({ seatRef: SEAT, plan: true }), other).toMatchObject({ ok: false, code: "pane_shape_unknown" });
      expect(refused.calls, other).toEqual([]);
    }
  });

  it.each([
    "node --pending-deprecation /absolute/bin/codex.js",
    "node --max-http-header-size 16384 /absolute/bin/codex.js",
    "node relative/bin/codex.js",
    "node /opt/codex/renamed-entry.js",
  ])("preserves the existing node launcher acceptance for %s without exact argv", async between => {
    const w = world({ between, facts: { 150: null } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "regression" })).toMatchObject({ ok: true });
    expect(w.calls).toContain("signalPid 150 TERM");
  });

  it("refuses a MainThread supervisor mentioning Codex outside its launcher script", async () => {
    const betweenName = "MainThread";
    for (const between of ["node /opt/supervisor.js --project=codex", "node /opt/codex-supervisor.js", "node -e codex", "node /opt/tools.js /usr/local/bin/codex", "node --require /absolute/bin/codex.js /opt/supervisor.js", "node --eval=0 /absolute/bin/codex.js", "node --title /absolute/bin/codex.js /opt/supervisor.js"]) {
      const w = world({ between, betweenName, facts: { 150: facts({ exe: "/usr/bin/node", argv: between.split(" ") }) } });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "regression" }), between).toMatchObject({ ok: false, code: "pane_shape_unknown" });
      expect(w.calls, between).toEqual([]);
    }
  });

  it("recognizes a MainThread Codex launcher after Node options", async () => {
    const betweenName = "MainThread";
    for (const options of ["--no-warnings", "--enable-source-maps --no-warnings", "--require /opt/preload.js", "--import=/opt/preload.mjs", "--inspect=127.0.0.1:9229", "--"]) {
      const w = world({ between: `node ${options} /absolute/bin/codex.js`, betweenName, facts: { 150: facts({ exe: "/usr/bin/node", argv: ["node", ...options.split(" "), "/absolute/bin/codex.js"] }) } });
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true }), options).toMatchObject({ ok: true, paneShape: "shell_backed" });
      expect(w.calls).toEqual([]);
    }
  });

  it("uses exact argv to distinguish a MainThread supervisor from a spaced launcher path", async () => {
    const betweenName = "MainThread";
    const cases = [
      { argv: ["node", "--require", "/tmp/preload /absolute/bin/codex.js", "/opt/supervisor.js"], accepted: false },
      { argv: ["node", "--require", "/tmp/preload with spaces.js", "/opt/tools/bin/codex.js"], accepted: true },
      { argv: ["node", "--no-warnings", "/opt/my tools/bin/codex.js"], accepted: true },
    ];
    for (const { argv, accepted } of cases) {
      const w = world({ between: argv.join(" "), betweenName, facts: { 150: facts({ exe: "/usr/bin/node", argv }) } });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "regression" })).toMatchObject(accepted
        ? { ok: true, paneShape: "shell_backed" } : { ok: false, code: "pane_shape_unknown" });
      if (accepted) expect(w.calls).toContain("signalPid 150 TERM");
      else expect(w.calls).toEqual([]);
    }
  });

  it("refuses a MainThread launcher with unreadable exact argv", async () => {
    const betweenName = "MainThread";
    for (const observed of [null, facts({ exe: "/usr/bin/node" }), facts({ exe: "/usr/bin/node", argv: null }), facts({ exe: "/usr/bin/node", argv: [] })]) {
      const w = world({ between: "node /usr/local/bin/codex", betweenName, facts: { 150: observed } });
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "pane_shape_unknown" });
      expect(w.calls).toEqual([]);
    }
  });

  it.each(["survives", "launcher PID reused", "exits after KILL", "PID reused"])("checks launcher and native identities before KILL and resume: %s", async nativeState => {
    const w = world({ between: "node /usr/local/bin/codex", betweenName: "MainThread",
      facts: { 150: facts({ exe: "/usr/bin/node", argv: ["node", "/usr/local/bin/codex"] }) } });
    const signalPid = w.tmux.signalPid;
    w.tmux.signalPid = async (pid, signal) => {
      const result = await signalPid(pid, signal);
      if (nativeState !== "exits after KILL" || signal !== "KILL") {
        const launcherRows: NativeProcessRow[] = nativeState === "exits after KILL" || nativeState === "launcher PID reused"
          ? [{ pid: 150, ppid: 100, pgid: 150, tpgid: 150, executableName: "MainThread", command: "node /usr/local/bin/codex",
            startedAt: nativeState === "launcher PID reused" ? LATER : LSTART }] : [];
        w.setRows([shellRow(100, 100), ...launcherRows, codexRow(200, launcherRows.length ? 150 : 1, `-m gpt-5.5 -s workspace-write resume ${TOKEN}`,
          nativeState === "PID reused" ? LATER : LSTART)]);
      }
      return result;
    };
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "regression" });
    const survives = nativeState === "survives" || nativeState === "launcher PID reused";
    expect(result).toMatchObject({ ok: true, outcome: survives ? "not_started" : "restarted_account_unverified" });
    if (survives) expect(w.launches).toEqual([]);
    else expect(w.launches).toHaveLength(1);
    if (nativeState === "exits after KILL") expect(w.calls).toContain("signalPid 150 KILL");
    else expect(w.calls).not.toContain("signalPid 150 KILL");
  });

  it("recognizes a MainThread-named npm launcher only when its OS executable is Node", async () => {
    for (const exe of ["/usr/local/bin/node", "/usr/bin/python3", "", null]) {
      const w = world({ between: "node /usr/local/bin/codex", betweenName: "MainThread",
        facts: { 150: exe === null ? null : facts({ exe, argv: ["node", "/usr/local/bin/codex"] }) } });
      const result = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
      expect(result).toMatchObject(exe?.endsWith("/node")
        ? { ok: true, paneShape: "shell_backed" }
        : { ok: false, code: "pane_shape_unknown" });
      expect(w.calls).toEqual([]);
    }
  });

  it("refuses when the running Codex is on another conversation, or none can be proven", async () => {
    const other = world({ runningArgs: "-m gpt-5.5 -s workspace-write resume 019a-other" });
    expect(await other.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "resume_binding_unverified" });
    const fresh = world({ runningArgs: "-m gpt-5.5 -s workspace-write -C /work" });
    expect(await fresh.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "resume_binding_unverified" });
  });

  it("proves a fresh-launched Codex by its own native logs", async () => {
    const w = world({ runningArgs: "-m gpt-5.5 -s workspace-write -C /work", threadId: TOKEN });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, conversationProof: "native_logs" });
  });

  it("refuses a pane that is neither a shell running Codex nor Codex itself", async () => {
    const w = world();
    w.setRows([{ ...shellRow(100, 200), executableName: "python3", command: "python3 wrapper.py" }, codexRow(200, 100, `-m gpt-5.5 -s workspace-write resume ${TOKEN}`)]);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "pane_shape_unknown",
      detail: { panePid: 100, processChain: [{ pid: 200, ppid: 100, name: "codex" }, { pid: 100, ppid: 1, name: "python3" }] } });
  });

  it.each([true, false])("reports only process names and parent links for an unrecognized wrapper (plan: %s)", async plan => {
    const w = world({ between: "/usr/bin/python3 /private/project/wrapper.py --token private-wrapper-token" });
    const result = await w.service.restartInPlace({ seatRef: SEAT, plan, reason: "refresh hooks" });
    expect(result).toMatchObject({ ok: false, code: "pane_shape_unknown", guidance: expect.stringContaining("--plan --json") });
    expect((result as { detail: unknown }).detail).toEqual({ panePid: 100, processChain: [
      { pid: 200, ppid: 150, name: "codex" },
      { pid: 150, ppid: 100, name: "python3" },
      { pid: 100, ppid: 1, name: "bash" },
    ] });
    expect(JSON.stringify(result)).not.toMatch(/private-wrapper-token|\/private\/project|019a0000/);
    expect(w.calls).toEqual([]);
    expect(w.builds).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it("leaves an unavailable process name unknown rather than deriving it from command arguments", async () => {
    const w = world();
    w.setRows([shellRow(100, 150),
      { pid: 150, ppid: 100, pgid: 150, tpgid: 150, command: "/private/wrapper --token private-wrapper-token", startedAt: LSTART },
      codexRow(200, 150, `-m gpt-5.5 -s workspace-write resume ${TOKEN}`, LSTART, 150)]);
    const result = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(result).toMatchObject({ ok: false, code: "pane_shape_unknown" });
    expect((result as { detail: unknown }).detail).toEqual({ panePid: 100, processChain: [
      { pid: 200, ppid: 150, name: "codex" },
      { pid: 150, ppid: 100, name: null },
      { pid: 100, ppid: 1, name: "bash" },
    ] });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(w.calls).toEqual([]);
  });

  // #4628: an earlier start with no recorded result, while no restart of the seat runs in this daemon, is a result that
  // wasn't recorded, not a restart in flight: it is reported, not refused.
  it("an earlier restart with no recorded result, and none running, is reported as stale, not refused", async () => {
    const w = world();
    w.db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, 'seat.restart_in_place_started', '{}')").run("r", w.node.id);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "again" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified",
      staleRestart: { detail: expect.stringContaining("no restart of this seat is running in it") } });
  });

  it("refuses a direct-native pane whose remain-on-exit cannot be read (it could not be put back)", async () => {
    const w = world({ shape: "direct_native", remainOnExit: "unreadable" });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "tmux_probe_failed" });
  });

  // #3076: the typing-guard preflight follows lifecycle's rule: queue-only refuses no lifecycle work, an explicit hold does.
  it.each([
    [{ desired: true, effective: true, desiredLevel: "queue-only", effectiveLevel: "queue-only" }, true],
    [{ desired: true, effective: true }, false],
    [{ desired: true, effective: true, desiredLevel: "openrig-urgent", effectiveLevel: "openrig-urgent" }, false],
  ])("the typing-guard refusal follows lifecycle's rule (%j: restartable %s)", async (preference, restartable) => {
    const w = world();
    Object.defineProperty(w.tmux, "deliveryGuard", { value: { preference: () => preference, ownsLifecycle: () => true } });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    if (restartable) expect(plan).toMatchObject({ ok: true });
    else expect(plan).toMatchObject({ ok: false, code: "typing_guard_enabled" });
    expect(w.calls).toEqual([]);
  });

  it("names the shared seat refusals: reason, runtime, adopted session", async () => {
    const w = world();
    expect(await w.service.restartInPlace({ seatRef: SEAT })).toMatchObject({ ok: false, code: "missing_reason" });
    w.db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(w.node.id);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "not_codex" });
    // #3766: a Claude seat is the Claude restart's, unless the caller restarts Codex seats only (the provider switch).
    w.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = ?").run(w.node.id);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true, codexOnly: true })).toMatchObject({ ok: false, code: "not_codex" });
    w.db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(w.node.id);
    w.db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(w.session.id);
    const claimed = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(claimed).toMatchObject({ ok: false, code: "claimed_session" });
    // B5: the refusal's route is rig unclaim, then ending the process and its tmux session; rig down leaves a session
    // OpenRig didn't start running, so it isn't offered as the way to end this one.
    const guidance = (claimed as { guidance?: string }).guidance ?? "";
    expect(guidance).toMatch(/^To end this session, run rig unclaim '[^']+' \(it releases the session from OpenRig and leaves its process running\), then end that process and the underlying tmux session, including any remaining shell, so no session keeps the seat's name\. Closing only its viewing window leaves the tmux session running\. /);
    expect(guidance).toMatch(/rig down '[^']+' leaves a session OpenRig didn't start running\.$/);
    expect(guidance).not.toMatch(/run rig down/);
  });

  it("#3131: names rig launch for a recoverable seat whose tmux session is gone, and nothing for one that isn't", async () => {
    const w = world();
    w.tmux.probeSession = async () => ({ state: "absent" as const });
    const plain = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plain).toMatchObject({ ok: false, code: "session_not_live" });
    if (plain.ok) throw new Error("expected refusal");
    expect((plain as { guidance?: string }).guidance).toBeUndefined();
    // Recoverable, as OpenRig itself derives it: the session confirmed missing, and a usable snapshot holds this seat's token.
    new SeatIdentityStore(w.db).upsert({ nodeId: w.node.id, verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
      evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null }, sessionName: SEAT,
      observedAt: new Date(Date.now() + 1000).toISOString() });   // observed after the session's registration
    const rigId = w.db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(w.node.id) as { rig_id: string };
    w.db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data) VALUES (?, ?, ?, ?, ?)").run("snap-3131", rigId.rig_id, "manual", "complete",
      JSON.stringify({ rig: { id: rigId.rig_id, name: "r", createdAt: "2026-11-13T00:00:00Z", updatedAt: "2026-11-13T00:00:00Z" }, nodes: [], edges: [],
        sessions: [{ id: "sess-snap", nodeId: w.node.id, sessionName: SEAT, status: "detached", resumeType: "codex_id", resumeToken: TOKEN,
          restorePolicy: "resume_if_possible", lastSeenAt: null, createdAt: "2026-11-13T00:00:00Z", origin: "launched", startupStatus: "ready",
          startupCompletedAt: null }], checkpoints: {} }));
    const recoverable = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(recoverable).toMatchObject({ ok: false, code: "session_not_live",
      guidance: "The seat is recoverable from its saved conversation: rig launch 'r' 'dev.codex' (add --plan to preview)." });
  });

  it("names a seat handed over before 0.7.9 instead of pointing at rig unclaim", async () => {
    const w = world();
    w.db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(w.session.id);
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ ok: false, code: "claimed_session", guidance: expect.stringContaining("rig unclaim") });
    w.db.prepare("UPDATE nodes SET continuity_outcome = 'rebuilt', handover_result = 'complete', handover_at = ? WHERE id = ?")
      .run("2026-11-01T10:00:00.000Z", w.node.id);
    // The handover's successor is registered in its own commit (#4003): a session adopted later isn't its successor.
    w.db.prepare("UPDATE sessions SET created_at = '2026-11-01 10:00:00' WHERE id = ?").run(w.session.id);
    w.db.prepare("UPDATE occupant_tenures SET kind = 'handover', boot_at = '2026-11-01 10:00:00' WHERE node_id = ?").run(w.node.id);
    const result = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(result).toMatchObject({ ok: false, code: "claimed_session",
      guidance: "It keeps that origin until its next launched handover or managed launch." });
    if (result.ok) throw new Error("expected refusal");
    expect(result.message).toContain("last handover (rebuilt at 2026-11-01T10:00:00.000Z)");
    expect(result.message).toContain("in-place restart refuses it");
  });
});

describe("rig seat restart --keep-conversation: conflicting retained native-thread evidence", () => {
  const Y = "019fd98d-16a1-7981-8000-000000000002";

  it("refuses when a fully readable read of the running Codex's own logs names only another conversation: nothing stopped, nothing typed", async () => {
    for (const plan of [true, false]) {
      const w = world({ evidence: { thread: Y, fullyReadable: true } });
      const result = await w.service.restartInPlace({ seatRef: SEAT, ...(plan ? { plan: true } : { reason: "take the home's account" }) });
      expect(result).toMatchObject({ ok: false, code: "resume_binding_unverified",
        detail: { reason: "conflicting retained native-thread evidence", loggedConversation: Y } });
      expect((result as { message: string }).message).toMatch(/^Conflicting retained native-thread evidence: .*Nothing was stopped and nothing was typed\.$/);
      expect(w.calls).toEqual([]);
      expect(w.launches).toEqual([]);
      expect(w.events()).toEqual([]);
    }
  });

  it("keeps today's ok, with a note, whenever the evidence is incomplete, ambiguous, missing or the same conversation", async () => {
    const cases: Array<[CodexThreadEvidence, string]> = [
      [{ thread: TOKEN, fullyReadable: true }, "no other conversation logged"],
      [{ thread: Y, fullyReadable: false, incomplete: "unreadable" }, "not established: a native database was unreadable"],
      [{ thread: Y, fullyReadable: false, incomplete: "discovery" }, "not established: the native databases couldn't all be found"],
      [{ reason: "ambiguous_threads", fullyReadable: true }, "not established: ambiguous_threads"],
      [{ reason: "no_log_row", fullyReadable: true }, "not established: no_log_row"],
      [{ reason: "sqlite_unreadable", fullyReadable: false, incomplete: "unreadable" }, "not established: sqlite_unreadable"],
    ];
    for (const [evidence, note] of cases) {
      const w = world({ evidence });
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true }))
        .toMatchObject({ ok: true, conversationProof: "argv", currentConversation: note });
    }
    // Execute still restarts on incomplete evidence, exactly as before.
    const w = world({ evidence: { thread: Y, fullyReadable: false, incomplete: "discovery" } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "take the home's account" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(w.calls).toEqual(["signalPid 200 TERM"]);
  });

  it("argv naming no token keeps the native-logs proof unchanged, with no conflict check", async () => {
    const w = world({ runningArgs: "-m gpt-5.5 -s workspace-write -C /work", threadId: TOKEN, evidence: { thread: Y, fullyReadable: true } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(result).toMatchObject({ ok: true, conversationProof: "native_logs" });
    expect(result).not.toHaveProperty("currentConversation");
  });
});

describe("rig seat restart --keep-conversation: outcomes", () => {
  it("shell-backed: TERMs Codex (not the shell), resumes the same conversation once, records started and finished", async () => {
    const w = world();
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "take the home's account", operator: "op@r" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "shell_backed",
      oldProcess: { pid: 200 }, newProcess: { pid: 300, startedAt: LATER, sameExecutable: true } });
    expect(w.calls).toEqual(["signalPid 200 TERM"]);
    expect(w.launches).toHaveLength(1);
    expect(w.launches[0]).toEqual({ resumeToken: TOKEN, command: `env CODEX_HOME='${HOME}' codex -m 'gpt-5.5' -s workspace-write resume '${TOKEN}'` });
    expect(w.events().map((event) => [event.type, event.outcome])).toEqual([
      ["seat.restart_in_place_started", undefined], ["seat.restart_in_place_finished", "restarted_account_unverified"]]);
    expect(w.events().at(-1)).toMatchObject({ sessionId: w.session.id });
  });

  it.each([
    ["unchanged since the running Codex started", "Mon Oct 12 20:00:00 2026", false],
    ["changed after the running Codex started, before the restart", "Mon Oct 12 21:02:00 2026", true],
  ])("the auth-file key means the same in the plan and the result: auth.json %s", async (_label, authMtime, changed) => {
    const w = world({ authMtime });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true,
      account: { authFile: { changedBeforeRestart: changed, detail: expect.stringContaining("changed after the running Codex started") } } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "take the home's account" })).toMatchObject({
      ok: true, outcome: "restarted_account_unverified", newProcess: { startedAt: LATER },
      account: { authFile: { changedBeforeRestart: changed,
        detail: expect.stringContaining("changed after the old Codex started and before its replacement started") } } });
  });

  it.each([["at", LATER], ["after", "Mon Oct 12 21:06:00 2026"]])(
    "an auth.json changed %s the replacement's start reads false, and says whether the replacement read it is unknown", async (_when, authMtime) => {
      const w = world({ authMtime });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "take the home's account" })).toMatchObject({
        ok: true, outcome: "restarted_account_unverified", newProcess: { startedAt: LATER },
        account: { authFile: { changedBeforeRestart: false,
          detail: expect.stringContaining("changed at or after the replacement started, so whether the replacement read that change is unknown") } } });
    });

  it("not_started when Codex survives TERM and KILL: no resume is attempted", async () => {
    const w = world({ codexIgnoresSignals: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "not_started" });
    expect(w.calls).toEqual(["signalPid 200 TERM", "signalPid 200 KILL"]);
    expect(w.launches).toHaveLength(0);
  });

  it("incomplete with the sign-in step when Codex shows an auth gate; no fresh launch, no retry", async () => {
    const w = world({ launch: { ok: false, error: "Codex could not refresh the stored access token; an operator must sign in again before the session can resume.", recovery: "attention_required" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "incomplete", remainingStep: expect.stringContaining(`signs in to Codex in ${HOME}`),
      recoveryCommand: `codex -m 'gpt-5.5' -s workspace-write resume '${TOKEN}'`, account: { startupGate: expect.stringContaining("sign in") } });
    expect(w.launches).toHaveLength(1);
  });

  it("#1524 (b): an unproven resume asks for the live Codex to be checked and adopted first, not for another resume", async () => {
    const error = "Codex resume could not be proven within the resume window: no_log_row. The session was preserved; nothing was restarted.";
    const w = world({ launch: { ok: false, error, recovery: "attention_required", resumeUnproven: true, verifierInput: "none" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "incomplete", account: { startupGate: error } });
    const remaining = (result as { remainingStep: string }).remainingStep;
    expect(remaining).toContain("may still be running in the pane");
    expect(remaining).toContain(`rig reconcile-session ${SEAT} --no-launch`);
    expect(remaining).toContain("only if the original is gone");
    expect(remaining).not.toMatch(/^Resolve what Codex shows in the pane, then resume/);
    expect(w.launches).toHaveLength(1);
  });

  it.each([
    ["hook_trust_gate", "Codex is waiting for hook trust approval before the session can become interactive.", "Codex is waiting for a hook review decision in the pane"],
    ["trust_gate", "Codex is waiting for the folder trust prompt to be answered.", "Codex is waiting for a folder trust decision in the pane"],
    ["model_selection_gate", "Codex is waiting for model selection before the session can become interactive.", "Codex is waiting for a model choice in the pane"],
    ["update_gate", "Codex is showing an update prompt.", "Codex is waiting for an update decision OpenRig could not skip in the pane"],
  ])("incomplete names the %s startup gate and its native decision; it says what was typed and that nothing was retried", async (gate, error, step) => {
    const w = world({ launch: { ok: false, error, recovery: "attention_required", gate, verifierInput: "none", ...(gate === "update_gate" ? { gateChoice: true } : {}) } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    const recovery = `codex -m 'gpt-5.5' -s workspace-write resume '${TOKEN}'`;
    expect(result).toMatchObject({ ok: true, outcome: "incomplete", recoveryCommand: recovery,
      account: { startupGate: error, startupGateKind: gate } });
    const remaining = (result as { remainingStep: string }).remainingStep;
    expect(remaining).toContain(step);
    expect(remaining).toContain(`(${SEAT}, pane %1)`);
    expect(remaining).toContain(recovery);
    expect(remaining).toContain("That decision is for the person or an authorised operator");
    expect(remaining).toContain(`see it with \`rig capture ${SEAT}\``);
    expect(remaining).toContain("OpenRig typed nothing into this screen; nothing was retried or relaunched.");
    expect(remaining).not.toContain("answered");
    expect(remaining).not.toMatch(/\b(approve|trust all|choose|select|install)\b/i); // names the decision, never makes or prescribes it
    expect(w.launches).toHaveLength(1); // the one resume; no second launch
  });

  it("through the adapter: a skip key sent to an update prompt that stays on screen is reported as sent, never as nothing answered", async () => {
    const prompt = ["✨ Update available! 0.120.0 -> 0.121.0", "› 1. Update now (runs `npm install -g @openai/codex`)", "  2. Skip", "  3. Skip until next version", "Press enter to continue"].join("\n");
    const keys: string[][] = [];
    const tmux = { getPaneCommand: async () => "codex", capturePaneScreen: async () => prompt, capturePaneContent: async () => prompt,
      getPanePid: async () => 901, sendKeys: async (_: string, k: string[]) => { keys.push(k); return { ok: true }; } } as unknown as TmuxAdapter;
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: {} as never, sleep: async () => {},
      listProcesses: () => [{ pid: 901, ppid: 1, pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000", command: "codex", argv: ["codex"] }] });
    const launch = await adapter.verifyResumeInPane("impl", "tok");
    expect(keys).toEqual([["3"]]);
    const w = world({ launch });
    const remaining = (await w.service.restartInPlace({ seatRef: SEAT, reason: "x" }) as { remainingStep: string }).remainingStep;
    expect(remaining).toContain("Codex is waiting for an update decision OpenRig could not skip");
    expect(remaining).toContain("OpenRig sent the update prompt's skip key (3) once while checking the resume; nothing was retried or relaunched.");
    expect(remaining).not.toMatch(/typed nothing|answered/);
  });

  // #1524 (b), through the real adapter: what the adapter itself reports decides the step, not a flag the test supplies.
  it("through the adapter: a capture that times out before any proof result asks for the live Codex first, not another resume", async () => {
    const tmux = { getPanePid: async () => 901, capturePaneScreen: async () => "OpenAI Codex (v0.120.0)\n› Ask Codex to do anything",
      capturePaneContent: async () => "OpenAI Codex (v0.120.0)\n› Ask Codex to do anything",
      getPaneCommand: () => new Promise<string>((resolve) => setTimeout(() => resolve("codex"), 120)) } as unknown as TmuxAdapter;
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: {} as never, sleep: async () => {}, resumeProofWindowMs: 40,
      listProcesses: () => [{ pid: 901, ppid: 1, pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000", command: "codex resume tok", argv: ["codex", "resume", "tok"] }],
      readResumeEvidence: () => ({ threadId: "tok" }) });
    const launch = await adapter.verifyResumeInPane("impl", "tok");
    expect(launch).toMatchObject({ ok: false, recovery: "attention_required", resumeUnproven: true });
    const r = await report(launch);
    expect(r.remainingStep).toContain("may still be running in the pane");
    expect(r.remainingStep).toContain(`rig reconcile-session ${SEAT} --no-launch`);
    expect(r.remainingStep).not.toMatch(/^Resolve what Codex shows in the pane, then resume/);
  });

  it("through the adapter: a resume whose records name another conversation gets its own step, not the unproven one", async () => {
    const ready = "OpenAI Codex (v0.120.0)\n› Ask Codex to do anything";
    const tmux = { getPanePid: async () => 901, getPaneCommand: async () => "codex", capturePaneScreen: async () => ready, capturePaneContent: async () => ready } as unknown as TmuxAdapter;
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: {} as never, sleep: async () => {},
      listProcesses: () => [{ pid: 901, ppid: 1, pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000", command: "codex resume tok", argv: ["codex", "resume", "tok"] }],
      readResumeEvidence: () => ({ threadId: "another-thread" }) });
    const launch = await adapter.verifyResumeInPane("impl", "tok");
    expect(launch).toMatchObject({ ok: false, recovery: "attention_required", resumeMismatch: { opened: "another-thread" } });
    expect(launch).not.toHaveProperty("resumeUnproven");
    const r = await report(launch);
    expect(r.remainingStep).toContain("The resumed Codex opened another-thread, not the seat's conversation");
    expect(r.remainingStep).toContain("find the seat's conversation before resuming again");
    expect(r.remainingStep).not.toContain("didn't prove the conversation in time");
  });

  // An in-place restart did restart the pane, so its result never repeats the adapter's "nothing was restarted",
  // which stays true for a caller that restarted nothing.
  const ready = "OpenAI Codex (v0.120.0)\n› Ask Codex to do anything";
  const readyTmux = () => ({ getPanePid: async () => 901, getPaneCommand: async () => "codex", capturePaneScreen: async () => ready, capturePaneContent: async () => ready } as unknown as TmuxAdapter);
  it.each([
    ["unproven: no Codex process tied to the conversation", "codex", () => ({ threadId: "tok" })],
    ["disproved: the records name another conversation", "codex resume tok", () => ({ threadId: "another-thread" })],
  ] as const)("through the adapter, %s: the in-place result says the pane restarted and to check it", async (_case, command, evidence) => {
    const adapter = new CodexRuntimeAdapter({ tmux: readyTmux(), fsOps: {} as never, sleep: async () => {}, resumeProofWindowMs: 40,
      listProcesses: () => [{ pid: 901, ppid: 1, pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000", command, argv: command.split(" ") }],
      readResumeEvidence: evidence });
    const launch = await adapter.verifyResumeInPane("impl", "tok");
    // What every other caller shows is unchanged: the adapter's own result still says nothing was restarted.
    expect(launch).toMatchObject({ ok: false, error: expect.stringContaining("The session was preserved; nothing was restarted.") });
    const r = await report(launch);
    expect(r.message).toMatch(/^The pane restarted: the original Codex exited and the resume started in the same pane, but /);
    expect(r.message).toContain(`Check the pane with rig capture ${SEAT}.`);
    expect(JSON.stringify(r)).not.toContain("nothing was restarted");
  });

  // Round 4: the report's message, startupGate and step all describe the newest moment, through the real adapter.
  const UPDATING = ["✨ Update available! 0.120.0 -> 0.121.0", "Updating Codex..."].join("\n");
  const SKIPPABLE = ["✨ Update available! 0.120.0 -> 0.121.0", "› 1. Update now (runs `npm install -g @openai/codex`)", "  2. Skip", "  3. Skip until next version", "Press enter to continue"].join("\n");
  const RESUMED = "OpenAI Codex (v0.120.0)\n› Ask Codex to do anything";
  const BOOTING = "Loading conversation...";
  const CODEX_ROW = [{ pid: 901, ppid: 1, pgid: 901, tpgid: 901, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000", command: "codex", argv: ["codex"] }];
  function scriptedAdapter(screen: (n: number, keysSent: number) => string, sendResult: TmuxResult = { ok: true }) {
    let n = 0; let keysSent = 0;
    const tmux = { getPaneCommand: async () => "codex", getPanePid: async () => 901,
      capturePaneScreen: async () => screen(++n, keysSent), capturePaneContent: async () => screen(++n, keysSent),
      sendKeys: async () => { keysSent++; return sendResult; } } as unknown as TmuxAdapter;
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: {} as never, sleep: async () => {}, listProcesses: () => CODEX_ROW });
    return { adapter, captures: () => n, keys: () => keysSent };
  }
  async function updatingCaptures(): Promise<number> {
    const a = scriptedAdapter(() => UPDATING); await a.adapter.verifyResumeInPane("impl", "tok"); return a.captures();
  }
  async function report(launch: HarnessLaunchResult) {
    const w = world({ launch });
    return await w.service.restartInPlace({ seatRef: SEAT, reason: "x" }) as { message: string; remainingStep: string; account: { startupGate: string | null; startupGateKind: string | null } };
  }

  it.each([["resumed", RESUMED], ["booting", BOOTING]] as const)(
    "a final-poll recheck showing a %s screen leaves no older update text in the message, startupGate or step",
    async (_label, last) => {
      const total = await updatingCaptures() + 1;
      const a = scriptedAdapter((n) => (n === total ? last : n === total - 1 ? SKIPPABLE : UPDATING));
      const launch = await a.adapter.verifyResumeInPane("impl", "tok");
      expect(a.captures()).toBe(total);
      expect(launch).not.toHaveProperty("gate");
      const r = await report(launch);
      for (const text of [r.message, r.account.startupGate ?? "", r.remainingStep]) expect(text).not.toMatch(/update/i);
      expect(r.account.startupGateKind).toBeNull();
    });

  it("a skip key sent with only booting screens after it: the generic step says the key was sent", async () => {
    const a = scriptedAdapter((_n, keys) => (keys > 0 ? BOOTING : SKIPPABLE));
    const launch = await a.adapter.verifyResumeInPane("impl", "tok");
    expect(a.keys()).toBe(1);
    expect(launch).toMatchObject({ ok: false, verifierInput: "update_skip_key_sent" });
    expect(launch).not.toHaveProperty("gate");
    const r = await report(launch);
    expect(r.remainingStep).toContain("OpenRig sent the update prompt's skip key (3) once while checking the resume; nothing was retried or relaunched.");
    expect(r.message).not.toMatch(/update/i);
    expect(r.account.startupGate ?? "").not.toMatch(/update/i);
  });

  it("a failed skip-key send, through the adapter: no 'could not skip'; the effect is unknown in the message, startupGate and step", async () => {
    const total = await updatingCaptures() + 1;
    const a = scriptedAdapter((n) => (n >= total - 2 ? SKIPPABLE : UPDATING), { ok: false, code: "unknown", message: "injected send failure" } as TmuxResult);
    const launch = await a.adapter.verifyResumeInPane("impl", "tok");
    const r = await report(launch);
    expect(r.message).toContain("Could not send the update prompt's skip key (3): injected send failure; its effect is unknown.");
    expect(r.account.startupGate).toContain("Could not send the update prompt's skip key (3)");
    expect(r.remainingStep).toContain("The send failed, so the key's effect is unknown.");
    for (const text of [r.message, r.account.startupGate ?? "", r.remainingStep]) expect(text).not.toMatch(/could not skip/i);
  });

  it("an update screen without the recognised skip option is described neutrally: neither progress nor a waiting decision", async () => {
    const w = world({ launch: { ok: false, error: "Codex is showing an update prompt.", recovery: "attention_required", gate: "update_gate", gateChoice: false, verifierInput: "none" } });
    const remaining = (await w.service.restartInPlace({ seatRef: SEAT, reason: "x" }) as { remainingStep: string }).remainingStep;
    expect(remaining).toContain(`Codex is showing an update screen in the pane (${SEAT}, pane %1); see it with \`rig capture ${SEAT}\`. Check it before you run the recovery command`);
    expect(remaining).not.toMatch(/decision|in progress|waiting/);
  });

  it.each([
    ["sent", "update_skip_key_sent", "The last screen OpenRig saw, before it sent the update prompt's skip key (3), offered an update choice. What Codex showed after the key wasn't observed."],
    ["failed", "update_skip_key_failed", "The last screen OpenRig saw, before it tried to send the update prompt's skip key (3), offered an update choice. The send failed, so the key's effect is unknown."],
  ] as const)("a screen OpenRig acted on afterwards (skip key %s) is reported as the screen before that input", async (_label, verifierInput, opening) => {
    const w = world({ launch: { ok: false, error: "Codex is showing an update prompt.", recovery: "attention_required", gate: "update_gate", gateChoice: true, screenBeforeInput: true, verifierInput } });
    const remaining = (await w.service.restartInPlace({ seatRef: SEAT, reason: "x" }) as { remainingStep: string }).remainingStep;
    expect(remaining.startsWith(opening)).toBe(true);
    expect(remaining).toContain(`See it with \`rig capture ${SEAT}\` (pane %1), then run the recovery command`);
    expect(remaining).toMatch(/nothing was retried or relaunched\.$/i);
    expect(remaining).not.toMatch(/is waiting|could not skip/);
  });

  it("a launch result that doesn't say what was typed claims nothing about input", async () => {
    const w = world({ launch: { ok: false, error: "Codex is waiting for hook trust approval.", recovery: "attention_required", gate: "hook_trust_gate" } });
    const remaining = (await w.service.restartInPlace({ seatRef: SEAT, reason: "x" }) as { remainingStep: string }).remainingStep;
    expect(remaining).toMatch(/Nothing was retried or relaunched\.$/);
    expect(remaining).not.toMatch(/typed nothing|answered/);
  });

  it("the sign-in and generic steps are unchanged; an unnamed gate still says what kind it is", async () => {
    const signIn = world({ launch: { ok: false, error: "Codex could not refresh the stored access token; an operator must sign in again before the session can resume.", recovery: "attention_required", gate: "codex_auth_refusal" } });
    expect(await signIn.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({
      remainingStep: `Whoever owns the sign-in signs in to Codex in ${HOME}, then the conversation resumes with the recovery command.`,
      account: { startupGateKind: "codex_auth_refusal" } });
    const generic = world({ launch: { ok: false, error: "Codex is waiting for an MCP server decision.", recovery: "attention_required", gate: "mcp_gate" } });
    expect(await generic.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({
      remainingStep: "Resolve what Codex shows in the pane, then resume with the recovery command. Nothing was retried.",
      account: { startupGateKind: "mcp_gate" } });
    const unknown = world({ launch: { ok: false, error: "Codex resume could not be confirmed.", recovery: "attention_required" } });
    expect(await unknown.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({
      remainingStep: "Resolve what Codex shows in the pane, then resume with the recovery command. Nothing was retried.",
      account: { startupGateKind: null } });
  });

  it("--plan and the report show the --no-daemon launch flag as launch evidence only", async () => {
    const daemon = world();
    const absent = await daemon.service.restartInPlace({ seatRef: SEAT, plan: true }) as { codexNoDaemonFlag: { present: boolean; detail: string } };
    expect(absent.codexNoDaemonFlag).toEqual({ present: false,
      detail: "Launch evidence: the running Codex's command line has no --no-daemon. This doesn't show whether an app-server process, its login or any lock is involved." });
    const optOut = world({ runningArgs: `--no-daemon -m gpt-5.5 -s workspace-write resume ${TOKEN}` });
    expect(await optOut.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({
      codexNoDaemonFlag: { present: true, detail: "Launch evidence: the running Codex was started with --no-daemon. This doesn't show whether an app-server process, its login or any lock is involved." } });
    const restarted = await optOut.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(restarted).toMatchObject({ outcome: "restarted_account_unverified", codexNoDaemonFlag: { present: true } });
  });

  it("--plan and the report carry no process mode, and only a constant billing route for older CLIs", async () => {
    for (const runningArgs of [undefined, `--no-daemon -m gpt-5.5 -s workspace-write resume ${TOKEN}`]) {
      const w = world(runningArgs ? { runningArgs } : {});
      for (const result of [await w.service.restartInPlace({ seatRef: SEAT, plan: true }), await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })]) {
        expect(result).not.toHaveProperty("processMode");
        expect(result).toMatchObject({ billingRoute: { state: "unknown", detail: "Not reported." } });
        // A CLI before 0.7.0 prints this unguarded: the read must succeed.
        expect(`Billing route: ${(result as unknown as { billingRoute: { detail: string } }).billingRoute.detail}`).toBe("Billing route: Not reported.");
        // The launch flag's line still says it doesn't show app-server involvement.
        expect(result).toMatchObject({ codexNoDaemonFlag: { detail: expect.stringContaining("doesn't show whether an app-server process") } });
      }
    }
  });

  it("incomplete, never fresh, when Codex has no saved session for the conversation", async () => {
    const w = world({ launch: { ok: false, error: "Codex resume failed: no saved session found", recovery: "retry_fresh" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ outcome: "incomplete", remainingStep: expect.stringContaining("no fresh session was started") });
    expect(w.launches).toHaveLength(1);
  });

  it("proves the resume in the home the running Codex uses, in both pane shapes, though the seat declares none", async () => {
    // The seat has no env: home, so the adapter would fall back to the daemon's; the restart already read the real one.
    for (const shape of ["shell_backed", "direct_native"] as const) {
      const w = world({ shape, ...(shape === "direct_native" ? { remainOnExit: null } : {}) });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: shape });
      expect(w.proofHomes).toEqual([HOME]);
    }
  });

  it("native_unknown when the resumed process cannot be proven to be the conversation", async () => {
    const w = world({ identityFails: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "native_unknown", couldNotSee: [expect.stringContaining("identity")] });
  });

  it("direct-native: respawns without -k, restores remain-on-exit only after a verified live replacement", async () => {
    const w = world({ shape: "direct_native", remainOnExit: null });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "direct_native" });
    expect(result).not.toHaveProperty("paneHeld");
    expect(w.calls).toEqual(["remain-on-exit on", "remain-on-exit on", "signalPaneProcess TERM", `respawn env CODEX_HOME='${HOME}' codex -m 'gpt-5.5' -s workspace-write resume '${TOKEN}'`,
      "verifyResumeInPane", "restore remain-on-exit null"]);
  });

  // The direct respawn runs the built command itself, so it reports the dispatch, and the adapter commits what
  // that build deferred until then (sendResumeCommand does this for a typed command). A respawn that fails reports nothing.
  it("direct-native: the respawned command is reported as dispatched; a respawn that fails reports nothing", async () => {
    const ok = world({ shape: "direct_native", remainOnExit: null });
    await ok.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    // Red before this change: nothing was reported, so the adapter never committed the build's deferred roots.
    expect(ok.dispatched).toEqual([`env CODEX_HOME='${HOME}' codex -m 'gpt-5.5' -s workspace-write resume '${TOKEN}'`]);
    const failed = world({ shape: "direct_native", throwAt: "respawnPane", remainOnExit: null });
    await failed.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(failed.dispatched).toEqual([]);
  });

  it("direct-native failure keeps the dead pane held and says so", async () => {
    const w = world({ shape: "direct_native", remainOnExit: "off", launch: { ok: false, error: "readiness timeout", recovery: "attention_required" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ outcome: "incomplete", paneHeld: { option: "remain-on-exit", value: "on", previous: "off" } });
    expect(w.calls.some((call) => call.startsWith("restore"))).toBe(false);
  });

  it("peers sharing the Codex home are reported, not restarted", async () => {
    const w = world();
    const rigRepo = new RigRepository(w.db);
    rigRepo.addNode(rigRepo.findRigsByName("r")[0]!.id, "dev.peer", { runtime: "codex", cwd: "/work" });
    const result = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(result).toMatchObject({ peers: [{ logicalId: "dev.peer", home: "unknown", effect: expect.stringContaining("Not restarted; account unverified") }] });
  });
});

// #5016: the printed recovery command picks a workspace-write envelope's writable_roots form from the Codex version in the
// seat's current launch facts. An in-place restart keeps the occupant generation, so a replacement it dispatched records its
// own facts there, as a Claude in-place restart does; one it never dispatched leaves them as they were.
describe("#5016: an in-place restart records the replacement's launch facts for the printed recovery command", () => {
  const envelope = validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never" });
  const launchFacts = (codexVersion?: string): AppliedLaunchObservation =>
    ({ ...codexMemberLaunch(envelope).observation, ...(codexVersion ? { codexVersion } : {}) });
  /** The seat's last managed launch recorded `prior`; the store is what the printed command reads. */
  const recorded = (w: ReturnType<typeof world>, prior: AppliedLaunchObservation) => {
    const store = new AppliedLaunchObservationStore(w.db);
    expect(store.recordGeneration(w.sessionRegistry.currentOccupantTenure(w.node.id)!.generationUuid, prior)).toBe(true);
    return store;
  };
  /** The printed recovery command and its notes, from the seat's current launch facts. */
  const printed = (store: AppliedLaunchObservationStore, nodeId: string) => {
    const input = { codexPermissions: envelope, recordedLaunch: store.readCurrent(nodeId) };
    return { command: buildCodexResumeDisplay(TOKEN, input).command, notes: codexResumeDisplayNotes(input) };
  };

  it.each(["shell_backed", "direct_native"] as const)("%s: a restart onto Codex 0.178.0 records it, so the printed command leaves writable_roots out", async (shape) => {
    // Red before: the restart kept the 0.177.4 launch's facts, so the printed command still sent writable_roots=[], the
    // older Codex's form, with no note.
    const w = world({ shape, ...(shape === "direct_native" ? { remainOnExit: null } : {}), appliedLaunch: launchFacts("0.178.0") });
    const store = recorded(w, launchFacts("0.177.4"));
    expect(printed(store, w.node.id).command).toContain("sandbox_workspace_write.writable_roots=[]");
    // A plan builds the same command and records nothing.
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true });
    expect(store.readCurrent(w.node.id)?.codexVersion).toBe("0.177.4");
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "pick up Codex 0.178.0" }))
      .toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: shape });
    expect(store.readCurrent(w.node.id)).toMatchObject(launchFacts("0.178.0"));
    const after = printed(store, w.node.id);
    expect(after.command).not.toContain("writable_roots");
    expect(after.notes).toEqual([]);
  });

  it("a restart back onto Codex 0.177.4 records it, so the printed command sends writable_roots=[] again", async () => {
    // Red before: the 0.178.0 launch's facts stayed, so the printed command left writable_roots out for a seat now on 0.177.4.
    const w = world({ appliedLaunch: launchFacts("0.177.4") });
    const store = recorded(w, launchFacts("0.178.0"));
    expect(printed(store, w.node.id).command).not.toContain("writable_roots");
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "roll back to Codex 0.177.4" }))
      .toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(store.readCurrent(w.node.id)?.codexVersion).toBe("0.177.4");
    expect(printed(store, w.node.id)).toEqual({ command: expect.stringContaining("sandbox_workspace_write.writable_roots=[]"), notes: [] });
  });

  it("a replacement whose Codex version wasn't read clears the recorded one, and the printed command says it isn't recorded", async () => {
    // Red before: the 0.177.4 launch's version stayed, so the printed command kept writable_roots=[] with no note.
    const w = world({ appliedLaunch: launchFacts() });
    const store = recorded(w, launchFacts("0.177.4"));
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "pick up the new Codex" }))
      .toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(store.readCurrent(w.node.id)).not.toBeNull();
    expect(store.readCurrent(w.node.id)?.codexVersion).toBeUndefined();
    expect(printed(store, w.node.id)).toEqual({ command: expect.not.stringContaining("writable_roots"), notes: [CODEX_RESUME_VERSION_NOT_RECORDED] });
  });

  it("the real resume builder's facts, which leave out a version it didn't read, clear the recorded one too", async () => {
    // Red before: the 0.177.4 launch's version stayed. The adapter leaves the key out rather than setting it empty, so the
    // restart has to clear it instead of merging over it.
    const w = world({ realResumeBuilder: "without_env" });
    const store = recorded(w, { ...observeCodexSandbox("-s workspace-write"), networkOverride: false, codexVersion: "0.177.4" });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "pick up the new Codex" }))
      .toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(store.readCurrent(w.node.id)).toMatchObject({ value: "workspace-write", networkOverride: false });
    expect(store.readCurrent(w.node.id)?.codexVersion).toBeUndefined();
  });

  it.each(["shell_backed", "direct_native"] as const)("%s: a replacement that started but wasn't proven records its facts: it was started with the relaunch's arguments", async (shape) => {
    // Red before: the 0.177.4 launch's facts stayed, though the 0.178.0 relaunch was started in the pane.
    const w = world({ shape, remainOnExit: "off", appliedLaunch: launchFacts("0.178.0"),
      launch: { ok: false, error: "Codex resume could not be proven within the resume window: no_log_row.", recovery: "attention_required", resumeUnproven: true } });
    const store = recorded(w, launchFacts("0.177.4"));
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "pick up Codex 0.178.0" })).toMatchObject({ ok: true, outcome: "incomplete" });
    expect(store.readCurrent(w.node.id)?.codexVersion).toBe("0.178.0");
  });

  it.each<[string, WorldOptions, string]>([
    ["Codex survives TERM and KILL", { codexIgnoresSignals: true }, "not_started"],
    ["the direct-native pane can't be held", { shape: "direct_native", remainOnExit: "off", holdFails: "write" }, "not_started"],
    ["the resume command couldn't be typed", { launch: { ok: false, error: "Failed to send launch command: injected" } }, "incomplete"],
  ])("nothing dispatched (%s): the recorded launch facts stay as they were", async (_label, options, outcome) => {
    // Green before and after: a replacement that never started runs nothing new, so the prior launch's facts still hold.
    const w = world({ ...options, appliedLaunch: launchFacts("0.178.0") });
    const store = recorded(w, launchFacts("0.177.4"));
    const before = store.readCurrent(w.node.id);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "pick up Codex 0.178.0" })).toMatchObject({ ok: true, outcome });
    expect(store.readCurrent(w.node.id)).toEqual(before);
    expect(printed(store, w.node.id).command).toContain("sandbox_workspace_write.writable_roots=[]");
  });
});

describe("rig seat restart --keep-conversation --verify", () => {
  const turn = (type: string, payload: string, at = "2099-01-01T00:00:00Z") => JSON.stringify({ timestamp: at, type, payload: { type: payload } });

  async function restarted(options: WorldOptions) {
    const w = world({ ...options, screen: undefined });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
    if (options.screen) w.print(options.screen);
    return w;
  }

  it("moved needs a completed tool turn AND the expected account on Codex's status", async () => {
    const w = await restarted({ rollout: turn("response_item", "function_call_output"), screen: "  Account:  me@example.com (Pro)\n" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ ok: true, outcome: "moved" });
  });

  it("stays unverified with a tool turn but no account-specific evidence (plan-only status, or none asked)", async () => {
    const w = await restarted({ rollout: turn("response_item", "function_call_output"), screen: "  Account:  Pro plan\n" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_matched" } });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_requested" } });
  });

  it("stays unverified with the account but no tool turn, or with an error event", async () => {
    const screen = "Account: me@example.com\n";
    const none = await restarted({ rollout: turn("response_item", "message"), screen });
    expect(await none.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ outcome: "restarted_account_unverified", toolTurn: { state: "not_observed" } });
    const errored = await restarted({ rollout: [turn("response_item", "function_call_output"), turn("event_msg", "error")].join("\n"), screen });
    expect(await errored.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ outcome: "restarted_account_unverified", toolTurn: { errors: 1 } });
    const old = await restarted({ rollout: turn("response_item", "function_call_output", "2000-01-01T00:00:00Z"), screen });
    expect(await old.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ toolTurn: { completed: 0 } });
  });

  it("refuses when nothing was restarted, or the seat changed since", async () => {
    const w = world();
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: false, code: "no_restart_recorded" });
    const done = await restarted({});
    done.setRows([shellRow(100, 400), codexRow(400, 100, `-s workspace-write resume ${TOKEN}`, "Mon Oct 12 22:00:00 2026")]);
    expect(await done.service.verifyRestartInPlace({ seatRef: SEAT })).toMatchObject({ ok: false, code: "seat_restarted_since" });
  });
});

describe("effective settings parsing", () => {
  it("splits shellQuote output and reads codex flags, ignoring cwd, add-dirs and the resume target", () => {
    expect(shellWords(`codex --no-daemon -m 'gpt 5' -c 'model_reasoning_effort="high"' resume --add-dir '/a b' 'tok'`))
      .toEqual(["codex", "--no-daemon", "-m", "gpt 5", "-c", 'model_reasoning_effort="high"', "resume", "--add-dir", "/a b", "tok"]);
    expect(parseEffectiveSettings(["codex", "--model=x", "-p", "prof", "-a", "never", "--sandbox", "read-only", "-C", "/w", "--add-dir", "/d", "-c", "b=2", "-c", "a=1", "resume", "t"]))
      .toEqual({ model: "x", profile: "prof", sandbox: "read-only", approval: "never", bypass: false, config: ["a=1", "b=2"] });
    expect(parseEffectiveSettings(["codex", "--dangerously-bypass-approvals-and-sandbox", "constructor", "toString"]).bypass).toBe(true);
  });
});

describe("#1196 round 1: every exit after started records a result; stale starts don't lock the seat", () => {
  it.each([
    ["shell_backed", "signalPid", "stop", false],
    ["shell_backed", "sendResumeCommand", "resume", false],
    ["shell_backed", "readProcessAfter", "identity check", false],
    ["direct_native", "signalPaneProcess", "stop", true],
    ["direct_native", "respawnPane", "respawn", true],
    ["direct_native", "verifyResumeInPane", "resume", true],
    ["direct_native", "readProcessAfter", "identity check", true],
    ["direct_native", "restorePaneOption", "restoring remain-on-exit", true],
  ] as const)("%s: a throw at %s finishes as native_unknown (stage %s), and the seat can be previewed again", async (shape, throwAt, stage, held) => {
    const w = world({ shape, throwAt, remainOnExit: null });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "native_unknown", couldNotSee: [expect.stringContaining(`during ${stage}: injected failure at ${throwAt}`)] });
    expect((result as { paneHeld?: unknown }).paneHeld !== undefined).toBe(held);
    expect(w.events().map((event) => [event.type, event.outcome, event.paneHeld])).toEqual([
      ["seat.restart_in_place_started", undefined, undefined], ["seat.restart_in_place_finished", "native_unknown", held]]);
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).not.toMatchObject({ code: "restart_in_progress" });
  });

  function startedAt(w: ReturnType<typeof world>, createdAt: string) {
    w.db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'seat.restart_in_place_started', ?, ?)")
      .run("r", w.node.id, JSON.stringify({ oldPid: 77, pane: "%1" }), createdAt);
  }

  it("a started restart from before this daemon started is reported as stale, in --plan and execute, not refused", async () => {
    const w = world({ daemonStartedAt: new Date("2026-10-12T21:00:00Z") });
    startedAt(w, "2026-10-12 20:59:59");
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: true, staleRestart: { startedAt: "2026-10-12T20:59:59.000Z", oldPid: 77, pane: "%1" } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", staleRestart: { oldPid: 77 } });
  });

  // #4628: only a restart running in this daemon is in progress. A start under this daemon with no result and no restart
  // running is reported as stale, as one from before the daemon started is.
  it("a started restart under this daemon that isn't running in it is reported as stale, in --plan and execute, not refused", async () => {
    const w = world({ daemonStartedAt: new Date("2026-10-12T21:00:00Z") });
    startedAt(w, "2026-10-12 21:00:05");
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, staleRestart: {
      startedAt: "2026-10-12T21:00:05.000Z", oldPid: 77, pane: "%1", detail: expect.stringContaining("under this daemon") } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified", staleRestart: { oldPid: 77 } });
  });

  it("a restart running in this daemon is in progress to --plan until it records its result (#4628)", async () => {
    const during: unknown[] = [];
    const w = world({ onSignal: async () => { during.push(await w.service.restartInPlace({ seatRef: SEAT, plan: true })); } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(during).toEqual([expect.objectContaining({ ok: false, code: "restart_in_progress" })]);
    const after = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(after).toMatchObject({ ok: true, lastRestart: { outcome: "restarted_account_unverified" } });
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
    await expect(w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).rejects.toThrow("injected write failure");
    w.eventBus.persistWithinTransaction = persist;
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true,
      staleRestart: { detail: expect.stringContaining("no restart of this seat is running in it") } });
  });

  it("--plan shows the last recorded result", async () => {
    const w = world();
    await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, lastRestart: { outcome: "restarted_account_unverified" } });
  });

  // An unmatched start no longer refuses (#4628), so two can follow a recorded result: the result stays the last one shown.
  it("--plan keeps the last recorded result after two starts that recorded none, beside the newest as stale", async () => {
    const w = world({ daemonStartedAt: new Date("2026-10-12T21:00:00Z") });
    await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    startedAt(w, "2026-10-12 21:00:05");
    w.db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, 'seat.restart_in_place_started', ?, ?)")
      .run("r", w.node.id, JSON.stringify({ oldPid: 78, pane: "%1" }), "2026-10-12 21:00:06");
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true,
      lastRestart: { outcome: "restarted_account_unverified" }, staleRestart: { startedAt: "2026-10-12T21:00:06.000Z", oldPid: 78 } });
  });
});

describe("#1196 round 1: launch choices come from the running Codex (LOW-1); verify reads only post-restart output (LOW-2)", () => {
  it("passes the running argv's network override, --no-daemon and add-dirs to the relaunch", async () => {
    const w = world({ runningArgs: `--no-daemon -m gpt-5.5 -s workspace-write -c sandbox_workspace_write.network_access=true resume --add-dir /shared/state ${TOKEN}` });
    await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(w.builds).toEqual([{ running: { networkOverride: true, daemonOptOut: true, nonLoginShell: false, addDirs: ["/shared/state"] } }]);
  });

  it("reads the running Codex's non-login shell choice, so the relaunch keeps it", async () => {
    const w = world({ runningArgs: `-s workspace-write -c allow_login_shell=false resume ${TOKEN}` });
    await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(w.builds).toEqual([{ running: { networkOverride: false, daemonOptOut: false, nonLoginShell: true, addDirs: [] } }]);
  });

  it("an --add-dir holding a space survives whole: the relaunch reads the exact argv, not ps's whitespace split", async () => {
    // ps shows this Codex's argv joined by spaces, so its cwd's .git ("/home/u/my repo/.git") reads as "/home/u/my" + "repo/.git".
    const argv = ["/usr/local/bin/codex", "-m", "gpt-5.5", "-s", "workspace-write", "resume", TOKEN, "--add-dir", "/home/u/my repo/.git"];
    const w = world({ runningArgs: argv.slice(1).join(" "), runningArgv: argv, facts: { 200: facts({ argv }) } });
    await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(w.builds).toEqual([{ running: { networkOverride: false, daemonOptOut: false, nonLoginShell: false, addDirs: ["/home/u/my repo/.git"] } }]);
  });

  it("does not plan a restart when the saved token occurs only inside an argv option value", async () => {
    const argv = ["/usr/local/bin/codex", "resume", "--add-dir", `/tmp/${TOKEN}`, "019a0000-0000-7000-8000-000000000002"];
    const w = world({ runningArgs: argv.slice(1).join(" "), runningArgv: argv });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ ok: false, code: "resume_binding_unverified" });
    expect(w.calls).toEqual([]);
  });

  it("a /proc cmdline read keeps every argv word exactly: spaces and empty words included", () => {
    expect(procCmdlineArgv(Buffer.from("/usr/local/bin/codex\0resume\0tok\0--add-dir\0/home/u/my repo/.git\0"))).toEqual(
      ["/usr/local/bin/codex", "resume", "tok", "--add-dir", "/home/u/my repo/.git"]);
    expect(procCmdlineArgv("codex\0-c\0\0")).toEqual(["codex", "-c", ""]);
    expect(procCmdlineArgv("")).toBeNull();
  });

  it.skipIf(!fs.existsSync("/proc/self/cmdline"))("the default reader takes a process's exact argv from /proc, a word with a space included", async () => {
    const args = ["-e", "setTimeout(() => {}, 30000)", "my repo/.git"];
    const child = spawn(process.execPath, args, { stdio: "ignore" });
    try {
      // Until exec completes, /proc shows the parent's argv; wait for the child's own.
      for (let tries = 0; tries < 200 && !fs.readFileSync(`/proc/${child.pid}/cmdline`, "utf8").includes("my repo"); tries++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect((await defaultInPlaceRestartIo().readProcess(child.pid!))?.argv).toEqual([process.execPath, ...args]);
    } finally {
      child.kill();
    }
  });

  it("macOS facts: the launch record's exact argv and only CODEX_HOME and HOME; lsof's cwd and first executable", async () => {
    const launch = { argv: ["/opt/codex/bin/codex", "resume", "tok", "--add-dir", "/Users/u/my repo/.git"],
      env: { CODEX_HOME: "/Users/u/odd home/.codex", HOME: "/Users/u", OPENAI_API_KEY: "sk-never-kept", PATH: "/usr/bin" } };
    const lsof = "p42\nfcwd\nn/Users/u/my repo\nftxt\nn/opt/codex/bin/codex\nftxt\nn/usr/lib/dyld\n";
    const facts = await darwinProcessFacts(42, { launch: async () => launch, lsof: async () => lsof, isDirectory: (p) => p === "/Users/u/my repo" });
    expect(facts).toEqual({ cwd: "/Users/u/my repo", exe: "/opt/codex/bin/codex", env: { CODEX_HOME: "/Users/u/odd home/.codex", HOME: "/Users/u" }, argv: launch.argv });
  });

  it("macOS facts: no launch record is no facts; a cwd lsof can't give, or gives escaped, is null, never a guess", async () => {
    const launch = async () => ({ argv: ["codex"], env: { HOME: "/Users/u" } });
    expect(await darwinProcessFacts(42, { launch: async () => null, lsof: async () => "fcwd\nn/Users/u\n", isDirectory: () => true })).toBeNull();
    expect(await darwinProcessFacts(42, { launch, lsof: async () => { throw new Error("lsof timed out"); }, isDirectory: () => true }))
      .toEqual({ cwd: null, exe: null, env: { HOME: "/Users/u" }, argv: ["codex"] });
    // lsof prints a newline in a name as \n: that isn't the directory, so the restart refuses rather than relaunch elsewhere.
    expect((await darwinProcessFacts(42, { launch, lsof: async () => "fcwd\nn/Users/u/a\\nb\n", isDirectory: () => false }))?.cwd).toBeNull();
  });

  it.skipIf(process.platform !== "darwin")("the default reader on macOS takes a real process's exact argv, Codex home and cwd: spaces, quotes and accents included", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "restart facts \"q\" é "));
    const home = path.join(dir, "odd home", ".codex");
    const args = ["-e", "setTimeout(() => {}, 30000)", "my repo/.git"];
    const child = spawn(process.execPath, args, { stdio: "ignore", cwd: dir, env: { HOME: "/Users/nobody here", CODEX_HOME: home, PATH: "/usr/bin:/bin" } });
    // A daemon with no locale, as on a CI runner or under launchd: lsof would escape the é unless the reader gives it one.
    const locale = Object.fromEntries(["LC_ALL", "LC_CTYPE", "LANG"].map((key) => [key, process.env[key]]));
    for (const key of Object.keys(locale)) delete process.env[key];
    try {
      let facts: ProcessFacts | null = null;
      // Until exec completes, the launch record is the parent's; wait for the child's own.
      for (let tries = 0; tries < 100 && !facts?.argv?.includes("my repo/.git"); tries++) {
        facts = await defaultInPlaceRestartIo().readProcess(child.pid!);
        if (!facts?.argv?.includes("my repo/.git")) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(facts).toEqual({ cwd: fs.realpathSync(dir), exe: expect.stringMatching(/node/), env: { CODEX_HOME: home, HOME: "/Users/nobody here" },
        argv: [process.execPath, ...args] });
    } finally {
      for (const [key, value] of Object.entries(locale)) if (value !== undefined) process.env[key] = value;
      child.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the production adapter builds from the running choices without starting any probe", async () => {
    const { CodexRuntimeAdapter } = await import("../src/adapters/codex-runtime-adapter.js");
    const probes: string[] = [];
    const adapter = new CodexRuntimeAdapter({
      tmux: { getPaneCommand: async () => "codex" } as never,
      fsOps: { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {} },
      detectDaemonSupport: async () => { probes.push("daemon-support"); return { kind: "supported" } as never; },
      readNetworkDefault: async () => { probes.push("network"); return { apply: true, elapsedMs: 1 } as never; },
      verifyProfilePreflight: async () => { probes.push("profile"); return { ok: true } as never; },
      prepareTeamWorkspace: () => { probes.push("team-workspace"); return []; },
    });
    const binding = { id: "", nodeId: "n", attachmentType: "tmux", tmuxSession: SEAT, tmuxWindow: null, tmuxPane: "%1",
      cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/work", codexConfigProfile: "prof", teamPermissionDefault: true } as NodeBinding;
    const built = await adapter.buildResumeCommand(binding, { name: SEAT, resumeToken: TOKEN, running: { networkOverride: false, daemonOptOut: true, nonLoginShell: false, addDirs: ["/a b"] } });
    expect(probes).toEqual([]);
    expect(built).toMatchObject({ ok: true, core: expect.stringContaining("--no-daemon") });
    if (built.ok) {
      expect(built.core).toContain("--add-dir '/a b'");
      expect(built.core).not.toContain("network_access");
    }
  });

  it("an Account line from before the restart is not evidence", async () => {
    const w = world({ screenBefore: "  Account:  me@example.com (Pro)", rollout: JSON.stringify({ timestamp: "2099-01-01T00:00:00Z", type: "response_item", payload: { type: "function_call_output" } }) });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" }))
      .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });
    w.print("  Account:  Pro plan");
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" }))
      .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_matched" } });
    w.print("  Account:  me@example.com (Pro)");
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" })).toMatchObject({ outcome: "moved" });
  });
});

describe("--expect-account matches the account as a whole value (CodeRabbit on #1196)", () => {
  it("names the account exactly, not as part of a longer one", () => {
    expect(accountLineNames("Account: bob@corp.com (Plus)", "bob@corp.com")).toBe(true);
    expect(accountLineNames("Account: BOB@corp.com", "bob@corp.com")).toBe(true);
    expect(accountLineNames("Account: jimbob@corp.com", "bob@corp.com")).toBe(false);
    expect(accountLineNames("Account: bob@corp.com.au", "bob@corp.com")).toBe(false);
    expect(accountLineNames("Account: bob@corpXcom", "bob@corp.com")).toBe(false);
    expect(accountLineNames("Account: bob@corp.com", "  ")).toBe(false);
  });
});

describe("#1196 round 2: the shell branch keeps the running settings (F1)", () => {
  it("types the exact command built from the old argv: --no-daemon, the network override and every --add-dir survive", async () => {
    const w = world({ runningArgs: `--no-daemon -m gpt-5.5 -s workspace-write -c sandbox_workspace_write.network_access=true resume --add-dir /shared/one --add-dir /shared/two ${TOKEN}` });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", paneShape: "shell_backed" });
    // Built once, before anything stopped; nothing is prepared again after Codex exits.
    expect(w.builds).toEqual([{ running: { networkOverride: true, daemonOptOut: true, nonLoginShell: false, addDirs: ["/shared/one", "/shared/two"] } }]);
    expect(w.launches).toHaveLength(1);
    const typed = shellWords(w.launches[0]!.command);
    expect(typed).toContain("--no-daemon");
    expect(typed).toContain("sandbox_workspace_write.network_access=true");
    expect(typed.filter((_, index) => typed[index - 1] === "--add-dir")).toEqual(["/shared/one", "/shared/two"]);
  });

  it("the production adapter types the given command as is and verifies the resume", async () => {
    const { CodexRuntimeAdapter } = await import("../src/adapters/codex-runtime-adapter.js");
    const sent: string[] = [];
    const adapter = new CodexRuntimeAdapter({
      tmux: { sendShellCommand: async (_s: string, text: string) => { sent.push(text); return { ok: true }; } } as never,
      fsOps: { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {} },
    });
    const verified: string[] = [];
    (adapter as unknown as { verifyResumeInPane: (s: string, t: string) => Promise<HarnessLaunchResult> }).verifyResumeInPane =
      async (_s, token) => { verified.push(token); return { ok: true, resumeToken: token, resumeType: "codex_id" }; };
    const command = `env CODEX_HOME='${HOME}' codex --no-daemon resume --add-dir '/a b' '${TOKEN}'`;
    expect(await adapter.sendResumeCommand(SEAT, command, TOKEN)).toMatchObject({ ok: true });
    expect(sent).toEqual([command]);
    expect(verified).toEqual([TOKEN]);
  });
});

describe("#3253: a seat with process limits: a restart in place never stops for the limit", () => {
  it("a bare (direct-native) pane restarts as before, with the structured warning (its respawn carries no seat environment)", async () => {
    const control = world({ shape: "direct_native", remainOnExit: "off" });
    const expected = await control.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    const w = world({ shape: "direct_native", remainOnExit: "off", processLimited: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ outcome: (expected as { outcome?: string }).outcome,
      processLimits: { state: "not_applied", kind: "setup", retryable: false,
        reason: expect.stringContaining("respawns a bare pane without the seat's environment") } });
    expect("processLimits" in (expected as object)).toBe(false);
  });

  it("a shell-backed pane under its limit restarts in place as before, keeping its scope, with no warning", async () => {
    const w = world({ shape: "shell_backed", processLimited: "applied" });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).not.toMatchObject({ outcome: "not_started" });
    expect("processLimits" in (result as object)).toBe(false);
  });

  it("a bare pane whose process reads back under its limit is respawned in a new scope with it, without a warning", async () => {
    const w = world({ shape: "direct_native", remainOnExit: "off", processLimited: true, processLimitsKeep: { keep: true } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).not.toMatchObject({ outcome: "not_started" });
    expect("processLimits" in (result as object)).toBe(false);
    expect(w.respawnOpts).toEqual([expect.objectContaining({ keepLimitOf: w.node.id, processLimitsMode: "recovery" })]);
    // #3328: the launch dir rides along as launchEnv, not env, so the kept-scope branch is still the one that runs.
    expect(w.respawnOpts[0]).not.toHaveProperty("env");
  });

  it("#3328: a direct respawn gives the replacement the folder it runs in as its launch dir, with and without a kept limit", async () => {
    for (const keep of [true, false]) {
      const w = world({ shape: "direct_native", remainOnExit: "off", ...(keep ? { processLimited: true, processLimitsKeep: { keep: true } } : {}) });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(result, `keep=${keep}`).not.toMatchObject({ outcome: "not_started" });
      const opts = w.respawnOpts[0] as { cwd: string; launchEnv?: Record<string, string> };
      expect(opts.launchEnv, `keep=${keep}`).toEqual({ OPENRIG_SEAT_LAUNCH_DIR: opts.cwd });
      expect(opts, `keep=${keep}`).not.toHaveProperty("env");
    }
  });

  it("a bare pane kept in a new scope whose start can't be told reports unknown, not that it went on without the limit", async () => {
    const unknown = { state: "unknown" as const, kind: "unverified" as const, retryable: true, requested: { tasksMax: 256 },
      reason: "the seat's scope start was not confirmed in time; the seat was not started again" };
    const w = world({ shape: "direct_native", remainOnExit: "off", processLimited: true, processLimitsKeep: { keep: true },
      respawnProcessLimits: unknown });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ processLimits: unknown });
  });

  it("a respawn's process-limits notice reaches the report once: as processLimits, not also as a warning line", async () => {
    const notices = [
      { state: "unknown" as const, kind: "unverified" as const, retryable: true, requested: { tasksMax: 256 },
        reason: "the seat's scope start was not confirmed in time; the seat was not started again" },
      { state: "not_applied" as const, kind: "unverified" as const, retryable: true, requested: { tasksMax: 256 },
        reason: "the kept scope's launch could not be prepared: Default shell unavailable" },
    ];
    for (const notice of notices) {
      const w = world({ shape: "direct_native", remainOnExit: "off", processLimited: true, processLimitsKeep: { keep: true },
        respawnProcessLimits: notice, respawnWarnings: ["an unrelated respawn warning"] });
      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(result).toMatchObject({ processLimits: notice });
      expect(result.warnings).toEqual(expect.arrayContaining(["an unrelated respawn warning"]));
      expect(result.warnings).not.toContain(noticeLine(notice));
      expect(result.warnings.filter((line) => /process_limits requested/.test(line))).toEqual([]);
    }
  });

  it("a bare pane not under its limit goes on without it, with the plan's warning, and no scope is asked for", async () => {
    const notice = { state: "not_applied" as const, kind: "setup" as const, retryable: false, requested: { tasksMax: 256 },
      reason: "a restart in place respawns a bare pane and keeps only a limit that reads back as applied; it is not under the limit; a fresh launch applies it" };
    const w = world({ shape: "direct_native", remainOnExit: "off", processLimited: true, processLimitsKeep: { keep: false, notice } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ processLimits: notice });
    expect(w.respawnOpts[0]).not.toHaveProperty("keepLimitOf");
  });

  it("a shell-backed pane whose limit can't be read back says unknown, not that it went on without the limit", async () => {
    const w = world({ shape: "shell_backed", processLimited: "unknown" });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ processLimits: { state: "unknown", kind: "unverified", retryable: true } });
  });

  it("the warning is logged only once the restart has gone on", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const stopped = world({ shape: "shell_backed", processLimited: true, codexIgnoresSignals: true });
      expect(await stopped.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "not_started" });
      expect(warn.mock.calls.filter((call) => String(call[0]).startsWith("[restart in place]"))).toEqual([]);
      const went = world({ shape: "shell_backed", processLimited: true });
      await went.service.restartInPlace({ seatRef: SEAT, reason: "x" });
      expect(warn.mock.calls.filter((call) => String(call[0]).startsWith("[restart in place]"))).toHaveLength(1);
    } finally { warn.mockRestore(); }
  });

  it.each([
    ["applied", { state: "applied" }, undefined],
    ["not_applied", { state: "not_applied", reason: "not in a seat scope" }, { state: "not_applied", kind: "setup", retryable: false }],
    ["unsupported", { state: "unsupported", reason: "cgroup v1" }, { state: "not_applied", kind: "unsupported", retryable: false }],
    ["unknown", { state: "unknown", reason: "no pane pid" }, { state: "unknown", kind: "unverified", retryable: true }],
    ["an unreadable stored value", "invalid", { state: "not_applied", kind: "invalid", retryable: false }],
  ] as const)("a shell-backed pane whose limit reads back %s gets the classifier's warning", async (_name, readback, expected) => {
    const w = world({ shape: "shell_backed", processLimitsReadback: readback as SeatProcessLimitsReport | "invalid" });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).not.toMatchObject({ outcome: "not_started" });
    if (expected) expect(result).toMatchObject({ processLimits: expected });
    else expect("processLimits" in (result as object)).toBe(false);
  });

  it("a shell-backed pane not under its limit goes ahead too, and says so", async () => {
    const control = world({ shape: "shell_backed" });
    const expected = await control.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    const w = world({ shape: "shell_backed", processLimited: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ outcome: (expected as { outcome?: string }).outcome,
      processLimits: { state: "not_applied", kind: "setup", retryable: false,
        reason: expect.stringContaining("keeps the running process") } });
  });
});

describe("#1196 round 2: the pane hold comes first and the report says what is observed (F2)", () => {
  it.each(["write", "readback"] as const)("a hold that fails (%s) signals nothing and ends not_started, with no pane held", async (holdFails) => {
    const w = world({ shape: "direct_native", remainOnExit: "off", holdFails });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "not_started", message: expect.stringContaining("could not be held") });
    expect(result).not.toHaveProperty("paneHeld");
    expect(w.calls.some((call) => call.startsWith("signal"))).toBe(false);
    expect(w.calls.some((call) => call.startsWith("respawn"))).toBe(false);
    expect(w.events().at(-1)).toMatchObject({ type: "seat.restart_in_place_finished", outcome: "not_started", paneHeld: false });
  });

  it("a pane that disappears is reported as gone, with the original exited, never as still running or held", async () => {
    const w = world({ shape: "direct_native", remainOnExit: null, paneVanishes: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ ok: true, outcome: "incomplete", observedAfterStop: { pane: "gone", process: "exited" },
      message: expect.stringContaining("pane is gone"), remainingStep: expect.stringContaining("new pane") });
    expect(result).not.toHaveProperty("paneHeld");
    expect(JSON.stringify(result)).not.toContain("still running");
    expect(w.events().at(-1)).toMatchObject({ outcome: "incomplete", paneHeld: false });
  });

  it("a Codex that survives TERM and KILL in a direct pane is observed running, and the pane stays held", async () => {
    const w = world({ shape: "direct_native", remainOnExit: null, codexIgnoresSignals: true });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    expect(result).toMatchObject({ outcome: "not_started", observedAfterStop: { pane: "present", process: "running" }, paneHeld: { value: "on" } });
  });
});

describe("#1196 round 2: account evidence only from lines produced after the restart (F3)", () => {
  const rollout = JSON.stringify({ timestamp: "2099-01-01T00:00:00Z", type: "response_item", payload: { type: "function_call_output" } });

  it("review-r2's case: an old Account line that stays in the frame across the restart never gives moved", async () => {
    // Rows above and below the cursor, unchanged across the restart: nothing about the cursor matters now.
    const w = world({ screenBefore: "header\n\n\n\n\n\n\n\n\n  Account:  me@example.com (Pro)\nfooter", rollout });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" }))
      .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });
  });

  it("an old matching line plus a new plan-only line is not_matched, not moved", async () => {
    const w = world({ screenBefore: "Account: me@example.com", rollout });
    await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    w.print("Account: Pro plan");
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" }))
      .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_matched" } });
  });

  it("no record of the pane's text at the restart means not_observed", async () => {
    const w = world({ rollout });
    await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    w.db.prepare("UPDATE events SET payload = json_set(payload, '$.accountTextAtRestart', NULL) WHERE type = 'seat.restart_in_place_finished'").run();
    w.print("Account: me@example.com");
    expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" }))
      .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });
  });

  it("the event log keeps digests, not account names", async () => {
    const w = world({ screenBefore: "Account: me@example.com" });
    await w.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    const finished = w.events().at(-1)!;
    expect(Object.values(finished.accountTextAtRestart.counts)).toEqual([1]);
    expect(JSON.stringify(finished)).not.toContain("example.com");
  });
});

// #1264: tmux trims the oldest history once it's full, so the verdict can't depend on how much is kept.
describe("--verify compares only text after the restart, however much history tmux has trimmed since", () => {
  const rollout = JSON.stringify({ timestamp: "2099-01-01T00:00:00Z", type: "response_item", payload: { type: "function_call_output" } });
  const OLD = "  Account:  me@example.com (Pro)";
  const filler = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `output line ${from + i}`).join("\n");
  const verify = (w: ReturnType<typeof world>) => w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "me@example.com" });

  // Two old /status lines, then twelve lines of output; the last three are the visible screen.
  async function restartedAfterOldStatus() {
    const w = world({ screenBefore: [OLD, OLD, filler(1, 12)].join("\n"), rollout });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
    return w;
  }

  it("a new /status line counts after the old copies are trimmed (main reported it unverified)", async () => {
    const w = await restartedAfterOldStatus();
    w.print(filler(13, 20));
    w.trim(2);
    w.print(OLD);
    expect(await verify(w)).toMatchObject({ outcome: "moved", accountEvidence: { state: "matched" } });
  });

  it("still counts it when trimming has cut into the anchor, or removed all of it", async () => {
    const partly = await restartedAfterOldStatus();
    partly.trim(5);
    partly.print(OLD);
    expect(await verify(partly)).toMatchObject({ outcome: "moved" });

    const whole = await restartedAfterOldStatus();
    whole.print(filler(13, 20));
    whole.trim(11);
    whole.print(OLD);
    expect(await verify(whole)).toMatchObject({ outcome: "moved" });
  });

  it("a line from before the restart never counts as new, trimmed or not", async () => {
    // In history above the anchor, with nothing new printed.
    const above = await restartedAfterOldStatus();
    above.print(filler(13, 20));
    above.trim(1);
    expect(await verify(above)).toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });

    // On the screen at the restart (after the anchor), with the whole anchor trimmed since.
    const onScreen = world({ screenBefore: [filler(1, 12), OLD].join("\n"), rollout });
    await onScreen.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    onScreen.print(filler(13, 20));
    onScreen.trim(12);
    expect(await verify(onScreen)).toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });

    // Inside the anchor itself, with the anchor's start trimmed.
    const inAnchor = world({ screenBefore: [filler(1, 4), OLD, filler(5, 12)].join("\n"), rollout });
    await inAnchor.service.restartInPlace({ seatRef: SEAT, reason: "x" });
    inAnchor.trim(4);
    expect(await verify(inAnchor)).toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });
  });

  it("a copy of the anchor on the screen at the restart doesn't move where counting starts", async () => {
    // History ends with the anchor (a to h) and one more line; the screen shows an old /status, then the anchor again.
    const anchor = "abcdefgh".split("").map((letter) => `step ${letter}`);
    const w = world({ screenBefore: [...anchor, "tail", OLD, ...anchor].join("\n"), screenRows: 9, rollout });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
    w.erase(8);
    expect(await verify(w)).toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });
  });

  it("captures that don't line up give a whole-pane baseline: a new /status line still counts, the old one never does", async () => {
    // The history-only capture read a, b, tail; by the whole-pane capture the pane read b, tail, then an old /status.
    const restartMisaligned = async () => {
      const w = world({ screenBefore: ["b", "tail", OLD].join("\n"), historyCapture: "a\nb\ntail", rollout });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ outcome: "restarted_account_unverified" });
      expect(w.events().at(-1)!.accountTextAtRestart.anchor).toEqual([]);
      return w;
    };
    const fresh = await restartMisaligned();
    fresh.print(OLD);
    expect(await verify(fresh)).toMatchObject({ outcome: "moved", accountEvidence: { state: "matched" } });

    const unchanged = await restartMisaligned();
    expect(await verify(unchanged)).toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });
  });

  it("a restart recorded with the earlier whole-pane counts is still compared as before", async () => {
    const w = await restartedAfterOldStatus();
    w.db.prepare("UPDATE events SET payload = json_remove(json_set(payload, '$.accountLinesAtRestart', json(?)), '$.accountTextAtRestart') WHERE type = 'seat.restart_in_place_finished'")
      .run(JSON.stringify({ [createHash("sha256").update(OLD.trim()).digest("hex").slice(0, 16)]: 2 }));
    w.print(OLD);
    expect(await verify(w)).toMatchObject({ outcome: "moved" });
  });
});

describe("accountTextMark", () => {
  const key = (line: string) => createHash("sha256").update(line).digest("hex").slice(0, 16);
  it("counts from where the anchor ends in history, not from a later copy on the screen", () => {
    expect(accountTextMark({ history: "a\nb\ntail", all: "a\nb\ntail\nAccount: x\na\nb" }))
      .toEqual({ anchor: [key("a"), key("b")], counts: { [key("Account: x")]: 1 } });
  });
  it("counts the whole pane, with no anchor, when the two captures don't line up", () => {
    expect(accountTextMark({ history: "a\nb\ntail", all: "b\ntail\nAccount: x" })).toEqual({ anchor: [], counts: { [key("Account: x")]: 1 } });
  });
  it("records nothing when the pane couldn't be read", () => {
    expect(accountTextMark(null)).toBeNull();
  });
});

describe("linesAfterAnchor", () => {
  const key = (line: string) => createHash("sha256").update(line).digest("hex").slice(0, 16);
  it("takes the anchor's last occurrence, so a repeat only shortens what is compared", () => {
    expect(linesAfterAnchor(["a", "b", "x", "a", "b", "y"], [key("a"), key("b")])).toEqual(["y"]);
  });
  it("uses the longest surviving end of a trimmed anchor, and everything when none survives", () => {
    expect(linesAfterAnchor(["b", "c", "y"], [key("a"), key("b"), key("c")])).toEqual(["y"]);
    expect(linesAfterAnchor(["y", "z"], [key("a"), key("b")])).toEqual(["y", "z"]);
    expect(linesAfterAnchor(["y"], [])).toEqual(["y"]);
  });
});


describe("post-relaunch identity observation window", () => {
  // Synthetic process tables model the saved launcher-only observation, not native timing.
  // Reuse the existing row builders and lifecycle fixture; only observation is staged.
  const replacement = (shape: Shape, token = TOKEN): NativeProcessRow[] => {
    const root = shape === "shell_backed" ? 100 : 300;
    return [shellRow(root, 350),
      { pid: 350, ppid: root, pgid: 350, tpgid: 350, executableName: "sh", startedAt: LATER,
        command: "/bin/sh /tmp/openrig-tmux-send-fixture.txt" },
      { pid: 351, ppid: 350, pgid: 350, tpgid: 350, executableName: "node", startedAt: LATER,
        command: `/usr/bin/node /opt/codex/bin/codex.js resume ${token}` },
      codexRow(400, 351, `-m gpt-5.5 -s workspace-write resume ${token}`, LATER, 350)];
  };
  const verdicts = (w: ReturnType<typeof world>) => w.db.prepare("SELECT verdict FROM observed_identity ORDER BY rowid")
    .all() as Array<{ verdict: string }>;
  const auditVerdicts = (w: ReturnType<typeof world>) => w.db.exec(`
    CREATE TEMP TABLE observed_identity (verdict TEXT);
    CREATE TEMP TRIGGER observe_identity_insert AFTER INSERT ON seat_identity_verdicts
      BEGIN INSERT INTO observed_identity VALUES (NEW.verdict); END;
    CREATE TEMP TRIGGER observe_identity_update AFTER UPDATE ON seat_identity_verdicts
      BEGIN INSERT INTO observed_identity VALUES (NEW.verdict); END;
  `);

  it.each(["shell_backed", "direct_native"] as const)("%s: waits for the native child, keeps truthful verdicts and launches once", async (shape) => {
    const rows = replacement(shape);
    const w = world({ shape, replacementRows: read => read <= 4 ? rows.slice(0, -1) : rows,
      afterReplacementYield: async () => {
        // Only the launcher runs before the native child appears: missing proof, so unconfirmed.
        expect(verdicts(w).at(-1)?.verdict).toBe("unconfirmed");
        expect(w.events().map(event => event.type)).toEqual(["seat.restart_in_place_started"]);
        expect(w.sessionRegistry.getBindingForNode(w.node.id)?.tmuxPane).toBe("%1");
        if (shape === "direct_native") expect(await w.tmux.getPaneLocalOption("%1", "remain-on-exit")).toBe("on");
      } });
    auditVerdicts(w);
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "observe the replacement" });
    expect(result).toMatchObject({ outcome: "restarted_account_unverified", newProcess: { pid: 400 }, account: { verdict: "unverified" } });
    expect(w.replacementYields).toEqual([1, 1]);
    // Two null attempts each use one strict OS read and one secondary snapshot.
    // The successful attempt uses two fresh strict reads and ONE cached secondary snapshot.
    expect(w.replacementReads).toBe(7);
    expect(verdicts(w).map(row => row.verdict)).toEqual(["unconfirmed", "unconfirmed", "verified"]);
    expect(w.events().map(event => [event.type, event.outcome])).toEqual([
      ["seat.restart_in_place_started", undefined], ["seat.restart_in_place_finished", "restarted_account_unverified"]]);
    expect(w.builds).toHaveLength(1);
    expect(w.calls.filter(call => /signal.*TERM/.test(call))).toHaveLength(1);
    if (shape === "shell_backed") expect(w.launches).toHaveLength(1);
    else {
      expect(w.calls.filter(call => call.startsWith("respawn "))).toHaveLength(1);
      expect(w.calls.filter(call => call.startsWith("restore remain-on-exit"))).toEqual(["restore remain-on-exit null"]);
    }
  });

  it("keeps immediate success immediate, with two fresh strict reads and one secondary snapshot", async () => {
    const w = world({ replacementRows: () => replacement("shell_backed") });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "ready now" }))
      .toMatchObject({ outcome: "restarted_account_unverified" });
    expect(w.replacementYields).toEqual([]);
    expect(w.replacementReads).toBe(3);
  });

  it.each(["shell_backed", "direct_native"] as const)("%s: exhausts the default 31 evaluations without another launch", async (shape) => {
    const rows = replacement(shape).slice(0, -1);
    const w = world({ shape, replacementRows: () => rows, replacementTiming: { pollMs: 100, timeoutMs: 3_000 } });
    auditVerdicts(w);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "no native evidence" }))
      .toMatchObject({ outcome: "native_unknown" });
    expect(w.replacementYields).toEqual(Array(30).fill(100));
    // The final failed attempt reads the process table once more to name the failing check; earlier attempts do not.
    expect(w.replacementReads).toBe(63);
    expect(verdicts(w).map(row => row.verdict)).toEqual(Array(31).fill("unconfirmed"));
    expect(w.events()).toHaveLength(2);
    expect(w.builds).toHaveLength(1);
    if (shape === "shell_backed") expect(w.launches).toHaveLength(1);
    else {
      expect(w.calls.filter(call => call.startsWith("respawn "))).toHaveLength(1);
      expect(w.calls.some(call => call.startsWith("restore remain-on-exit"))).toBe(false);
      expect(await w.tmux.getPaneLocalOption("%1", "remain-on-exit")).toBe("on");
    }
  });

  it.each(["wrong token", "missing token", "conflicting native", "wrong OS executable"])("never promotes stable invalid evidence: %s", async kind => {
    const rows = replacement("shell_backed");
    if (kind === "wrong token") rows[3] = { ...rows[3]!, command: "/usr/local/bin/codex resume other-thread", argv: ["/usr/local/bin/codex", "resume", "other-thread"] };
    if (kind === "missing token") rows[3] = { ...rows[3]!, command: "/usr/local/bin/codex", argv: ["/usr/local/bin/codex"] };
    if (kind === "conflicting native") rows.push(codexRow(401, 351, `resume ${TOKEN}`, LATER, 350));
    if (kind === "wrong OS executable") rows[3] = { ...rows[3]!, executableName: "node" };
    const w = world({ replacementRows: () => rows });
    const report = await w.service.restartInPlace({ seatRef: SEAT, reason: "invalid evidence" });
    expect(report).toMatchObject({ outcome: "native_unknown" });
    expect(w.replacementYields).toEqual([1, 1]);
    // The final failed attempt reads the process table once more to name the failing check; earlier attempts do not.
    // The wrong-token case says the conversation the running Codex resumed does not match the record, without printing it.
    expect(w.replacementReads).toBe(7);
    if (kind === "wrong token") {
      expect(JSON.stringify(report)).toContain("does not match the seat's record");
      expect(JSON.stringify(report)).not.toContain("other-th");
    }
    expect(w.launches).toHaveLength(1);
  });

  it("allows an earlier token mismatch to resolve only into a later fully valid pair", async () => {
    const good = replacement("shell_backed");
    const bad = good.map(row => row.pid === 400 ? { ...row, command: "/usr/local/bin/codex resume other-thread", argv: ["/usr/local/bin/codex", "resume", "other-thread"] } : row);
    const w = world({ replacementRows: read => read <= 2 ? bad : good });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "later valid proof" }))
      .toMatchObject({ outcome: "restarted_account_unverified" });
    expect(w.replacementYields).toEqual([1]);
    expect(w.replacementReads).toBe(5);
  });

  it("does not join a drifting first/second fingerprint across attempts", async () => {
    const good = replacement("shell_backed");
    const drift = good.map(row => row.pid === 400 ? { ...row, startedAt: LSTART } : row);
    const w = world({ replacementRows: read => read === 2 ? drift : good });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "stable second attempt" }))
      .toMatchObject({ outcome: "restarted_account_unverified" });
    expect(w.replacementYields).toEqual([1]);
    expect(w.replacementReads).toBe(6);
  });

  it("keeps a failed secondary snapshot conjunct after each positive strict proof", async () => {
    const w = world({ replacementRows: read => read % 3 === 0 ? [] : replacement("shell_backed") });
    auditVerdicts(w);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "secondary absent" })).toMatchObject({ outcome: "native_unknown" });
    expect(w.replacementYields).toEqual([1, 1]);
    expect(w.replacementReads).toBe(9);
    // These are truthful strict-identity verdicts, not a completed-restart claim.
    expect(verdicts(w).map(row => row.verdict)).toEqual(["verified", "verified", "verified"]);
    expect(w.events().at(-1)).toMatchObject({ outcome: "native_unknown" });
  });

  it.each(["lost", "changed", "ambiguous", "pid changed"])("keeps the pane join mandatory: %s", async kind => {
    const w = world({ replacementRows: () => replacement("shell_backed") });
    const list = w.tmux.listPanes.bind(w.tmux);
    const pid = w.tmux.getPanePid.bind(w.tmux);
    w.tmux.listPanes = async session => {
      const panes = await list(session);
      if (!w.relaunched) return panes;
      if (kind === "lost") return [];
      if (kind === "changed") return panes.map(pane => ({ ...pane, id: "%2" }));
      if (kind === "ambiguous") return [...panes, { ...panes[0]!, id: "%2" }];
      return panes;
    };
    w.tmux.getPanePid = async target => w.relaunched && kind === "pid changed" ? 101
      : w.relaunched && kind === "changed" && target === "%1" ? null : pid(target);
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "pane join fails" })).toMatchObject({ outcome: "native_unknown" });
    expect(w.replacementYields).toEqual([1, 1]);
    expect(w.launches).toHaveLength(1);
  });

  it.each([[5, "restarted_account_unverified", 7], [7, "native_unknown", 7]] as const)(
    "native appears at OS read %i: respects the last allowed attempt", async (appearAt, outcome, reads) => {
      const rows = replacement("shell_backed");
      const w = world({ replacementRows: read => read < appearAt ? rows.slice(0, -1) : rows });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "budget boundary" })).toMatchObject({ outcome });
      expect(w.replacementYields).toEqual([1, 1]);
      // The 7 for read 7 includes the one extra read on the final failed attempt (6 before it).
      expect(w.replacementReads).toBe(reads);
    });

  it("preserves thrown-error finalization instead of resampling an exception", async () => {
    const w = world({ replacementRows: () => replacement("shell_backed").slice(0, -1),
      afterReplacementYield: () => { throw new Error("observation sleep failed"); } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "throw during observation" }))
      .toMatchObject({ outcome: "native_unknown", couldNotSee: [expect.stringContaining("observation sleep failed")] });
    expect(w.replacementYields).toEqual([1]);
    expect(w.replacementReads).toBe(2);
    expect(w.events()).toHaveLength(2);
    expect(w.launches).toHaveLength(1);
  });
});

describe("rig seat restart-in-place: launch_wrapper forwarding (#2328 B1)", () => {
  it.each([
    ["shell_backed", "codex", "bash"],
    ["shell_backed", "node", "zsh"],
    ["direct_native", "codex", "/usr/bin/zsh"],
    ["direct_native", "node", "/bin/bash"],
  ] as const)(
    "%s (foreground=%s, shell=%s): forwards persisted launch_wrapper and launchShell to buildResumeCommand and retains the quoted wrapper prefix before the Codex entry while preserving model, effort, identity, settings and history validation",
    async (shape, foreground, configuredShell) => {
      const wrapper = ["mtn", "sandbox", "--profile=dev team", "--"];
      const rollout = JSON.stringify({ timestamp: "2099-01-01T00:00:00Z", type: "response_item", payload: { type: "function_call_output" } });
      const w = world({
        shape,
        paneCommandBefore: foreground,
        ...(shape === "shell_backed" ? { rootShell: configuredShell } : { remainOnExit: null, defaultShell: configuredShell }),
        launchWrapper: wrapper,
        realResumeBuilder: "env",
        savedEffort: { authored: "medium", choice: "high" },
        runningArgs: `--no-daemon -m gpt-5.5 -c model_reasoning_effort="medium" -s workspace-write -c check_for_update_on_startup=false resume --add-dir /shared/one ${TOKEN}`,
        screenBefore: "  Account:  old@example.com (Pro)",
        rollout,
      });

      expect(await w.tmux.getPaneCommand(SEAT)).toBe(foreground);

      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
      expect(plan).toMatchObject({
        ok: true,
        planOnly: true,
        paneShape: shape,
        conversationId: TOKEN,
        settings: {
          effective: { model: "gpt-5.5", sandbox: "workspace-write" },
          saved: { model: "gpt-5.5", effort: "high" },
          effort: { running: "medium", relaunch: "high", changes: true, source: "seat_choice" },
        },
      });
      expect(w.builds).toEqual([
        {
          running: { networkOverride: false, daemonOptOut: true, nonLoginShell: false, addDirs: ["/shared/one"] },
          launchWrapper: wrapper,
          launchShell: configuredShell,
        },
      ]);

      const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "wrapped account restart" });
      expect(result).toMatchObject({
        ok: true,
        outcome: "restarted_account_unverified",
        paneShape: shape,
        oldProcess: { pid: shape === "shell_backed" ? 200 : 100 },
        newProcess: { pid: 300, startedAt: LATER, sameExecutable: true },
      });
      expect(w.builds).toHaveLength(2);
      expect(w.builds[1]).toEqual({
        running: { networkOverride: false, daemonOptOut: true, nonLoginShell: false, addDirs: ["/shared/one"] },
        launchWrapper: wrapper,
        launchShell: configuredShell,
      });

      const expectedPrefix = `'${path.join(w.wrapperBinDir!, "mtn")}' 'sandbox' '--profile=dev team' '--' '${path.join(w.wrapperBinDir!, "codex")}'`;
      const launchedCommand = shape === "shell_backed"
        ? w.launches[0]!.command
        : w.calls.find((call) => call.startsWith("respawn "))!.slice("respawn ".length);
      expect(launchedCommand).toContain(expectedPrefix);
      expect(launchedCommand).toContain("--no-daemon -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer=\"user\"' -m 'gpt-5.5' -c 'model_reasoning_effort=\"high\"' resume");
      expect(launchedCommand).toContain(`'${TOKEN}' -C '/work' --add-dir '/shared/one'`);
      // The running Codex kept its login shell, so the relaunch does too.
      expect(launchedCommand).not.toContain("allow_login_shell");
      if (shape === "shell_backed") {
        expect(w.calls).toEqual(["signalPid 200 TERM"]);
        expect(w.launches).toEqual([{ command: launchedCommand, resumeToken: TOKEN }]);
      } else {
        expect(w.calls).toEqual([
          "remain-on-exit on",
          "remain-on-exit on",
          "signalPaneProcess TERM",
          `respawn ${launchedCommand}`,
          "verifyResumeInPane",
          "restore remain-on-exit null",
        ]);
      }

      // History anchor and post-restart account verification remain intact.
      expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "old@example.com" }))
        .toMatchObject({ outcome: "restarted_account_unverified", accountEvidence: { state: "not_observed" } });
      w.print("  Account:  new@example.com (Pro)");
      expect(await w.service.verifyRestartInPlace({ seatRef: SEAT, expectAccount: "new@example.com" }))
        .toMatchObject({ ok: true, outcome: "moved", accountEvidence: { state: "matched" } });
    },
  );

  it("a wrapped restart of a running non-login Codex keeps the non-login setting exactly once after the wrapper", async () => {
    const wrapper = ["mtn", "sandbox", "--"];
    const rollout = JSON.stringify({ timestamp: "2099-01-01T00:00:00Z", type: "response_item", payload: { type: "function_call_output" } });
    // The same running Codex as the cells above, launched with the non-login setting.
    const w = world({
      shape: "shell_backed", paneCommandBefore: "codex", rootShell: "bash", launchWrapper: wrapper, realResumeBuilder: "env",
      savedEffort: { authored: "medium", choice: "high" },
      runningArgs: `--no-daemon -m gpt-5.5 -c model_reasoning_effort="medium" -s workspace-write -c check_for_update_on_startup=false -c allow_login_shell=false resume --add-dir /shared/one ${TOKEN}`,
      screenBefore: "  Account:  old@example.com (Pro)",
      rollout,
    });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "wrapped non-login restart" })).toMatchObject({ ok: true });
    expect(w.builds.at(-1)).toMatchObject({ running: { nonLoginShell: true }, launchWrapper: wrapper, launchShell: "bash" });
    const launchedCommand = w.launches[0]!.command;
    expect(launchedCommand).toContain(`'${path.join(w.wrapperBinDir!, "mtn")}' 'sandbox' '--' '${path.join(w.wrapperBinDir!, "codex")}'`);
    expect(launchedCommand.split("allow_login_shell=false").length - 1).toBe(1);
  });

  it("leaves unconfigured NodeBinding and produced commands unchanged when no launch_wrapper is selected", async () => {
    const w = world({ realResumeBuilder: "env" });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "unwrapped restart" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(w.builds).toEqual([{ running: { networkOverride: false, daemonOptOut: false, nonLoginShell: false, addDirs: [] } }]);
    expect("launchWrapper" in w.builds[0]!).toBe(false);
    expect("launchShell" in w.builds[0]!).toBe(false);
    expect(w.launches[0]!.command).toContain(`'${path.join(w.wrapperBinDir!, "codex")}' -s workspace-write '-c' 'check_for_update_on_startup=false' -c 'approvals_reviewer="user"' -m 'gpt-5.5' resume '${TOKEN}'`);
    expect(w.launches[0]!.command).not.toContain("mtn");
  });

  it.each([
    { form: "separate short", args: ["-C", "/seat root"], expected: "/seat root" },
    { form: "separate long", args: ["--cd", "/seat root"], expected: "/seat root" },
    { form: "long equals", args: ["--cd=/seat root"], expected: "/seat root" },
    { form: "joined short", args: ["-C/seat root"], expected: "/seat root" },
    { form: "joined short equals", args: ["-C=/seat root"], expected: "/seat root" },
    { form: "relative joined", args: ["-C../seat root"], expected: "/seat root" },
    { form: "last directory", args: ["-C", "/first", "-C=/seat root"], expected: "/seat root" },
    { form: "no directory", args: [], expected: "/work" },
    { form: "other options' values", args: ["--add-dir", "-C/extra", "--image", "-C=/image"], expected: "/work" },
    { form: "escaped prompt", args: ["--", "-C/prompt"], expected: "/work" },
    { form: "escaped prompt, spaced", args: ["--", "-C", "/prompt"], expected: "/work" },
  ])("keeps the running working root for $form on in-place restart", async ({ args, expected }) => {
    const argv = ["/usr/local/bin/codex", "-m", "gpt-5.5", "-s", "workspace-write", "-c", "check_for_update_on_startup=false", "resume", TOKEN, ...args];
    const w = world({ realResumeBuilder: "env", runningArgs: argv.slice(1).join(" "), runningArgv: argv });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "preserve working root" }))
      .toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(w.launches[0]!.command).toContain(`resume '${TOKEN}' -C '${expected}'`);
  });

  it.each([{ args: ["-C../target"] }, { args: ["-C=../target"] }, { args: ["--cd", "../target"] }])(
    "does not stop when relative cwd $args has no verified Codex process directory", async ({ args }) => {
      const argv = ["/usr/local/bin/codex", "-m", "gpt-5.5", "-s", "workspace-write", "-c", "check_for_update_on_startup=false", "resume", TOKEN, ...args];
      const w = world({ realResumeBuilder: "env", runningArgv: argv, runningArgs: argv.slice(1).join(" "), facts: { 200: facts({ cwd: null }) } });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "unknown relative base" }))
        .toMatchObject({ ok: false, code: "settings_unverified" });
      expect(w.calls).not.toContainEqual(expect.stringMatching(/^signal/));
      expect(w.launches).toEqual([]);
    },
  );

  it("an absolute cwd needs no Codex process-directory base", async () => {
    const argv = ["/usr/local/bin/codex", "-m", "gpt-5.5", "-s", "workspace-write", "-c", "check_for_update_on_startup=false", "resume", TOKEN, "-C=/other/target"];
    const w = world({ realResumeBuilder: "env", runningArgv: argv, runningArgs: argv.slice(1).join(" "), facts: { 200: facts({ cwd: null }) } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "absolute root" })).toMatchObject({ ok: true });
    expect(w.launches[0]!.command).toContain(`resume '${TOKEN}' -C '/other/target'`);
  });

  // Codex launched with -C works there while its process cwd stays the launcher's, so the relaunch keeps the running -C.
  it("relaunches in the running Codex's -C directory, and in the observed directory when it had none", async () => {
    const argv = ["/usr/local/bin/codex", "-m", "gpt-5.5", "-s", "workspace-write", "-c", "check_for_update_on_startup=false", "resume", TOKEN, "-C", "/seat root"];
    const withRoot = world({ realResumeBuilder: "env", runningArgs: `-m gpt-5.5 -s workspace-write -c check_for_update_on_startup=false resume ${TOKEN} -C /seat root`, runningArgv: argv });
    expect(await withRoot.service.restartInPlace({ seatRef: SEAT, reason: "keeps -C" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(withRoot.launches[0]!.command).toContain(`resume '${TOKEN}' -C '/seat root'`);

    const without = world({ realResumeBuilder: "env" });
    expect(await without.service.restartInPlace({ seatRef: SEAT, reason: "observed cwd" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(without.launches[0]!.command).toContain(`resume '${TOKEN}' -C '/work'`);
  });

  it("refuses before stopping or typing when launch_wrapper is selected but SeatLaunchEnvironment is unavailable (never falls back to bare)", async () => {
    const wrapper = ["mtn", "sandbox", "--"];
    const w = world({ launchWrapper: wrapper, realResumeBuilder: "without_env" });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({
      ok: false,
      code: "relaunch_unavailable",
      message: expect.stringContaining("launch_wrapper support unavailable; no agent started."),
    });
    const exec = await w.service.restartInPlace({ seatRef: SEAT, reason: "must not unwrap" });
    expect(exec).toMatchObject({
      ok: false,
      code: "relaunch_unavailable",
      message: expect.stringContaining("launch_wrapper support unavailable; no agent started."),
    });
    expect(w.builds).toEqual([
      { running: { networkOverride: false, daemonOptOut: false, nonLoginShell: false, addDirs: [] }, launchWrapper: wrapper, launchShell: "bash" },
      { running: { networkOverride: false, daemonOptOut: false, nonLoginShell: false, addDirs: [] }, launchWrapper: wrapper, launchShell: "bash" },
    ]);
    expect(w.calls).toEqual([]);
    expect(w.launches).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it.each([
    { label: "shell_backed fish root shell", shape: "shell_backed" as const, rootShell: "fish", expectedMsg: "launch_wrapper unavailable; no agent started." },
    { label: "shell_backed nu root shell", shape: "shell_backed" as const, rootShell: "nu", expectedMsg: "launch_wrapper unavailable; no agent started." },
    { label: "direct_native fish default-shell", shape: "direct_native" as const, defaultShell: "/usr/bin/fish", expectedMsg: "launch_wrapper unavailable; no agent started." },
    { label: "direct_native nu default-shell", shape: "direct_native" as const, defaultShell: "/usr/bin/nu", expectedMsg: "launch_wrapper unavailable; no agent started." },
    { label: "direct_native null default-shell", shape: "direct_native" as const, defaultShell: null, expectedMsg: "The shell that will run the wrapped relaunch could not be determined. Nothing was stopped." },
    { label: "direct_native missing getDefaultShell capability", shape: "direct_native" as const, defaultShell: "omitted" as const, expectedMsg: "The shell that will run the wrapped relaunch could not be determined. Nothing was stopped." },
  ])(
    "refuses before any signal, provider input or event when wrapped execution shell is unsupported or unknown ($label)",
    async ({ shape, rootShell, defaultShell, expectedMsg }) => {
      const wrapper = ["mtn", "sandbox", "--"];
      const w = world({
        shape,
        ...(rootShell !== undefined ? { rootShell } : {}),
        ...(defaultShell !== undefined ? { defaultShell } : {}),
        launchWrapper: wrapper,
        realResumeBuilder: "env",
      });
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
      expect(plan).toMatchObject({
        ok: false,
        code: "relaunch_unavailable",
        message: expect.stringContaining(expectedMsg),
      });
      const exec = await w.service.restartInPlace({ seatRef: SEAT, reason: "unsupported shell" });
      expect(exec).toMatchObject({
        ok: false,
        code: "relaunch_unavailable",
        message: expect.stringContaining(expectedMsg),
      });
      expect(w.calls).toEqual([]);
      expect(w.launches).toEqual([]);
      expect(w.events()).toEqual([]);
    },
  );

  // The relaunch is built while the running Codex is the pane's foreground. Asked which shell runs it, the pane names Codex,
  // so a seat on its own account home (whose launch needs a POSIX shell) was given a refusal for its relaunch.
  describe("a seat on its own account home, with no launch wrapper", () => {
    it.each([["shell_backed", "bash"], ["direct_native", "/bin/bash"]] as const)(
      "%s: the relaunch is built for the shell that will run it, on the seat's home, never as a refusal", async (shape, shell) => {
        const w = world({ shape, paneCommandBefore: "codex", accountHome: HOME, realResumeBuilder: "env",
          ...(shape === "shell_backed" ? { rootShell: shell } : { remainOnExit: null, defaultShell: shell }) });
        expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true, paneShape: shape });
        expect(w.builds[0]).toMatchObject({ launchShell: shell });
        expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "account restart on its own home" })).toMatchObject({ ok: true });
        const launched = shape === "shell_backed" ? w.launches[0]!.command : w.calls.find((call) => call.startsWith("respawn "))!.slice("respawn ".length);
        expect(launched).toContain("CODEX_HOME=");
        expect(launched).not.toContain("isolated account launch unavailable");
      });

    // tmux runs a one-argument respawn with the session's default shell, which a session can set apart from the global one
    // the relaunch was checked against before the stop.
    it("direct_native: the respawn runs the relaunch with the shell it was built for, not whichever default shell tmux gives the pane then", async () => {
      const w = world({ shape: "direct_native", paneCommandBefore: "codex", accountHome: HOME, realResumeBuilder: "env", remainOnExit: null, defaultShell: "/bin/bash" });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "account restart on its own home" })).toMatchObject({ ok: true });
      expect(w.respawnOpts).toEqual([expect.objectContaining({ shell: "/bin/bash" })]);
    });

    it("direct_native, with neither an account home nor a wrapper: the respawn names no shell, as before", async () => {
      const w = world({ shape: "direct_native", remainOnExit: "off" });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "x" })).not.toMatchObject({ outcome: "not_started" });
      expect(w.respawnOpts).toHaveLength(1);
      expect(w.respawnOpts[0]).not.toHaveProperty("shell");
    });

    it("a default shell that can't be read is refused while planning, before anything is stopped", async () => {
      const w = world({ shape: "direct_native", remainOnExit: null, defaultShell: null, accountHome: HOME, realResumeBuilder: "env" });
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: false, code: "relaunch_unavailable",
        message: "The shell that will run the relaunch on the seat's account home could not be determined. Nothing was stopped." });
      expect(w.calls).toEqual([]);
      expect(w.launches).toEqual([]);
      expect(w.events()).toEqual([]);
    });

    it("a shell that can't run it is refused at build, naming the account home, before anything is stopped", async () => {
      const w = world({ shape: "shell_backed", rootShell: "fish", accountHome: HOME, realResumeBuilder: "env" });
      const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
      expect(plan).toMatchObject({ ok: false, code: "relaunch_unavailable", message: expect.stringContaining("isolated account launch unavailable; no agent started.") });
      expect(JSON.stringify(plan)).not.toContain("launch_wrapper");
      expect(w.calls).toEqual([]);
      expect(w.launches).toEqual([]);
      expect(w.events()).toEqual([]);
    });

    it("a seat with neither an account home nor a wrapper names no shell, as before", async () => {
      const w = world();
      await w.service.restartInPlace({ seatRef: SEAT, plan: true });
      expect(w.builds[0]).not.toHaveProperty("launchShell");
    });
  });

  it("fails closed before any signal, provider input or event when the wrapper executable is missing on the daemon launch PATH", async () => {
    const wrapper = ["missing-wrapper", "sandbox", "--"];
    const w = world({
      launchWrapper: wrapper,
      realResumeBuilder: "env",
      wrapperEnvBins: ["codex", "rig"],
    });
    const plan = await w.service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({
      ok: false,
      code: "relaunch_unavailable",
      message: expect.stringContaining("launch_wrapper unavailable; no agent started."),
    });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "missing wrapper binary" });
    expect(result).toMatchObject({
      ok: false,
      code: "relaunch_unavailable",
      message: expect.stringContaining("launch_wrapper unavailable; no agent started."),
    });
    expect(w.builds).toEqual([
      { running: { networkOverride: false, daemonOptOut: false, nonLoginShell: false, addDirs: [] }, launchWrapper: wrapper, launchShell: "bash" },
      { running: { networkOverride: false, daemonOptOut: false, nonLoginShell: false, addDirs: [] }, launchWrapper: wrapper, launchShell: "bash" },
    ]);
    expect(w.calls).toEqual([]);
    expect(w.launches).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it("fails closed on corrupt stored nodes.launch_wrapper before signalling or launching", async () => {
    const w = world();
    w.db.prepare("UPDATE nodes SET launch_wrapper = '[]' WHERE id = ?").run(w.node.id);
    await expect(w.service.restartInPlace({ seatRef: SEAT, plan: true })).rejects.toThrow(/launch_wrapper/);
    await expect(w.service.restartInPlace({ seatRef: SEAT, reason: "corrupt row" })).rejects.toThrow(/launch_wrapper/);
    expect(w.calls).toEqual([]);
    expect(w.launches).toEqual([]);
    expect(w.events()).toEqual([]);
  });
});

describe("#3385: the restart completes an openrig-core upgrade waiting in the seat's Codex home", () => {
  const RESUME = `codex -m 'gpt-5.5' -s workspace-write resume '${TOKEN}'`;

  it("shell-backed: after the old Codex has stopped and before the resume, in the home the running Codex used", async () => {
    const w = world({ upgrade: async () => undefined });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "pick up openrig-core" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", warnings: [] });
    expect(w.calls).toEqual(["signalPid 200 TERM", `upgrade this seat ${HOME}; codex stopped; resumes 0`]);
    expect(w.launches).toHaveLength(1);
  });

  it("direct-native: after the pane's Codex has ended and before the respawn", async () => {
    const w = world({ shape: "direct_native", remainOnExit: null, upgrade: async () => undefined });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "pick up openrig-core" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(w.calls).toEqual(["remain-on-exit on", "remain-on-exit on", "signalPaneProcess TERM", `upgrade this seat ${HOME}; codex stopped; resumes 0`,
      `respawn env CODEX_HOME='${HOME}' ${RESUME}`, "verifyResumeInPane", "restore remain-on-exit null"]);
  });

  it("an upgrade still held by another seat is a warning naming it; the restart goes on", async () => {
    const waiting = "openrig-core 9.9.9 waits to install in /home/u/.codex: … Codex seats running there: dev-peer@r.";
    const w = world({ upgrade: async () => waiting });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "pick up openrig-core" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified", warnings: [waiting] });
    expect(w.launches).toHaveLength(1);
  });

  it("a failed upgrade step is a warning, not a stopped seat left unresumed", async () => {
    const w = world({ upgrade: async () => { throw new Error("config lock broke"); } });
    const result = await w.service.restartInPlace({ seatRef: SEAT, reason: "pick up openrig-core" });
    expect(result).toMatchObject({ ok: true, outcome: "restarted_account_unverified",
      warnings: ["The openrig-core upgrade check didn't run before the resume: config lock broke"] });
    expect(w.launches).toHaveLength(1);
  });

  it("a plan, and a restart that never stopped Codex, run no upgrade", async () => {
    const planned = world({ upgrade: async () => undefined });
    expect(await planned.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true, planOnly: true });
    expect(planned.calls).toEqual([]);
    const survived = world({ codexIgnoresSignals: true, upgrade: async () => undefined });
    expect(await survived.service.restartInPlace({ seatRef: SEAT, reason: "x" })).toMatchObject({ ok: true, outcome: "not_started" });
    expect(survived.calls).toEqual(["signalPid 200 TERM", "signalPid 200 KILL"]);
  });
});

describe("rig provider assign's plan over a Codex seat", () => {
  // #3625: the plan checks a Codex seat's restart with the restart preview (#3707), so it changes nothing, its Codex home's
  // config.toml included; a check that built the restart's own command would bring that file to the managed hooks block.
  const USER_CONFIG = '# user sentinel\nmodel = "fixture"\n';
  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

  function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "assign-plan-preview-")); roots.push(root);
    const home = path.join(root, "codex");
    fs.mkdirSync(path.join(home, "auth-profiles"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, "auth-profiles", "team.json"), "synthetic", { mode: 0o600 });
    fs.writeFileSync(path.join(home, "activity-relay.cjs"), "");
    const config = path.join(home, "config.toml");
    fs.writeFileSync(config, USER_CONFIG);
    // The running Codex's arguments are the ones the real builder relaunches with, so the check gets as far as the command.
    const w = world({ codexConfigHome: home, runningArgs: `-m gpt-5.5 -s workspace-write -c check_for_update_on_startup=false resume ${TOKEN}` });
    new ProviderAccountRefsRepository(w.db).add({ provider: "codex", label: "team", codexHome: home, login: "team" });
    const svc = new ProviderServiceImpl({ db: w.db, listRigs: () => w.db.prepare("SELECT id FROM rigs").all() as Array<{ id: string }>,
      env: { HOME: root, CODEX_HOME: home }, platform: "linux",
      claudePrecedence: async () => ({ conflicts: [], checked: [], notChecked: [] }) });
    const seatRestart = { plan: (seat: string) => w.service.restartInPlace({ seatRef: seat, plan: true }), run: vi.fn() };
    const plan = async () => {
      const planned = await svc.assignmentPlan({ rig: "r", provider: "codex", label: "team", includeOverrides: false, daemon: "host-a" }, seatRestart as never);
      if (!planned.ok) throw new Error(planned.message);
      return planned.plan;
    };
    const before = fs.readFileSync(config);
    const unchanged = () => {
      expect(fs.readFileSync(config)).toEqual(before);
      expect(fs.readFileSync(config, "utf8")).not.toContain("OPENRIG MANAGED");
    };
    return { w, home, plan, unchanged };
  }

  it("checks a seat it would switch with the preview, and leaves the home's config.toml byte-for-byte as it was", async () => {
    const { w, plan, unchanged } = setup();
    const p = await plan();
    expect(p.rows).toEqual([expect.objectContaining({ seat: SEAT, effect: "change", precheck: { safe: true, reasons: [] } })]);
    expect(w.previews).toEqual([true]);
    unchanged();
    expect(w.calls).toEqual([]);
  });

  it("checks an unchanged seat that restarts with the home the same way", async () => {
    const { w, home, plan, unchanged } = setup();
    const rigId = (w.db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(w.node.id) as { rig_id: string }).rig_id;
    // Another seat of the rig on the same home switches it; this seat is on team as an earlier apply left it.
    const other = new RigRepository(w.db).addNode(rigId, "dev.other", { runtime: "codex", cwd: "/work" });
    new SessionRegistry(w.db).registerSession(other.id, "dev-other@r");
    const repo = new ProviderAccountAssignmentsRepository(w.db);
    repo.setIntent({ rigId, provider: "codex", label: "team", reference: "the login team", requestedBy: null, at: "t" });
    repo.saveResult({ rigId, provider: "codex", nodeId: w.node.id, seat: SEAT, label: "team", kind: "switched", detail: "d", recovery: null,
      activity: "idle", at: "t", applied: { account: { kind: "codex_saved_login", file: null, codexHome: home, login: "team" }, file: null, fileKind: null, codexHome: home, codexLogin: "team" } });
    const p = await plan();
    expect(p.rows.find((r) => r.seat === SEAT)).toMatchObject({ effect: "unchanged", asApplied: true, precheck: { safe: true, reasons: [] } });
    expect(p.rows.find((r) => r.seat === "dev-other@r")).toMatchObject({ effect: "change" });
    expect(w.previews.length).toBeGreaterThan(0);
    expect(w.previews.every(Boolean)).toBe(true);
    unchanged();
    expect(w.calls).toEqual([]);
  });

  it.each([
    ["another rig takes", "taken"],
    ["another rig shares (both rigs active)", "shared"],
    ["no seat has (the rig is archived, with no replacement)", "gone"],
  ] as const)("the switch's restart carries the seat it was selected as: a name %s while the switch awaits its check restarts nothing", async (_case, mode) => {
    const { w, home } = setup();
    const rigs = new RigRepository(w.db);
    const rigId = (w.db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(w.node.id) as { rig_id: string }).rig_id;
    const svc = new ProviderServiceImpl({ db: w.db, listRigs: () => w.db.prepare("SELECT id FROM rigs").all() as Array<{ id: string }>,
      env: { HOME: path.dirname(home), CODEX_HOME: home }, platform: "linux",
      codexLogins: { list: () => ["team"], save: () => ({ ok: false, reason: "not_configured" }), activate: () => ({ ok: true }) },
      claudePrecedence: async () => ({ conflicts: [], checked: [], notChecked: [] }) });
    // While the switch awaits its own check, the rig is archived and another rig named r, with the same member, is the one
    // the name resolves to (or, archived alone, the name resolves to nothing).
    let otherNode: string | null = null;
    let moved = false;
    const takeName = () => {
      moved = true;
      rigs.archiveRig(rigId);
      if (mode === "gone") return;
      const other = rigs.createRig("r");
      const node = rigs.addNode(other.id, "dev.codex", { runtime: "codex", cwd: "/work" });
      const registry = new SessionRegistry(w.db);
      registry.updateStatus(registry.registerSession(node.id, SEAT).id, "running");
      otherNode = node.id;
      // Both rigs active: the name reaches two seats.
      if (mode === "shared") rigs.unarchiveRig(rigId);
    };
    let checks = 0;
    // The route's in-place restart, passing the node it's given.
    const seatRestart = {
      plan: async (seat: string, nodeId?: string) => {
        const r = await w.service.restartInPlace({ seatRef: seat, plan: true, ...(nodeId !== undefined ? { nodeId } : {}) });
        // The plan's check, the apply's own plan, then the switch's check: the name moves on the last.
        if (++checks === 3) takeName();
        return r;
      },
      run: vi.fn((seat: string, reason: string, nodeId?: string) => w.service.restartInPlace({ seatRef: seat, reason, ...(nodeId !== undefined ? { nodeId } : {}) })),
    };
    const request = { rig: "r", provider: "codex" as const, label: "team", includeOverrides: false, daemon: "host-a" };
    const planned = await svc.assignmentPlan(request, seatRestart);
    if (!planned.ok) throw new Error(planned.message);
    const applied = await svc.applyAssignment({ ...request, digest: planned.plan.digest, requestedBy: null }, { seatRestart });
    if (!applied.ok) throw new Error(applied.message);
    expect(moved).toBe(true);
    expect(seatRestart.run).toHaveBeenCalledWith(SEAT, expect.any(String), w.node.id);
    // Nothing was restarted, in either seat's pane, and the result is the selected seat's, with no command by its name.
    expect(w.calls).toEqual([]);
    expect(w.events().filter((e) => e.type !== "seat.restart_in_place.planned")).toEqual([]);
    const [result] = applied.report.results;
    expect(result).toMatchObject({ seat: SEAT, kind: "unknown" });
    expect(result!.detail).toContain(mode === "shared" ? "now names more than one seat, not only the one this restart was for; nothing was restarted"
      : mode === "gone" ? `"${SEAT}" no longer names the seat this restart was for, or any seat; nothing was restarted`
      : `now names the seat in rig r (${(w.db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(otherNode) as { rig_id: string }).rig_id}), not the one this restart was for; nothing was restarted`);
    expect(result!.recovery).toBeUndefined();
    expect(result!.detail).not.toContain("rig seat restart");
    expect(result!.detail).toContain("It has no restart command: a restart reaches a seat by its session name, and that name doesn't reach this seat alone.");
    const saved = new ProviderAccountAssignmentsRepository(w.db).results(rigId, "codex");
    expect(saved.map((r) => [r.nodeId, r.kind])).toEqual([[w.node.id, "unknown"]]);
  });

  it.each([true, false])("a restart queued behind the seat's removal (its lease held first) finds no seat: by the node it was for, refused by name (pinned: %s)", async (pinned) => {
    const w = world();
    // The removal holds the seat's lifecycle lease; the restart reads its target only after the node is gone.
    Object.defineProperty(w.tmux, "deliveryGuard", { value: { preference: () => undefined, ownsLifecycle: () => false,
      lifecycle: async (_ids: string[], fn: () => Promise<unknown>) => { new RigRepository(w.db).deleteNode(w.node.id); return fn(); } } });
    const r = await w.service.restartInPlace({ seatRef: SEAT, reason: "moved", ...(pinned ? { nodeId: w.node.id } : {}) });
    expect(r).toMatchObject(pinned
      ? { ok: false, code: "seat_name_shared", message: `"${SEAT}" no longer names the seat this restart was for, or any seat; nothing was restarted.` }
      : { ok: false, code: "seat_not_found" });
    expect(w.calls).toEqual([]);
  });

  it("the switch's check again after waiting for the home carries the seat too: a name another rig took meanwhile is refused before any effect", async () => {
    const { w, home } = setup();
    const rigs = new RigRepository(w.db);
    const rigId = (w.db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(w.node.id) as { rig_id: string }).rig_id;
    const svc = new ProviderServiceImpl({ db: w.db, listRigs: () => w.db.prepare("SELECT id FROM rigs").all() as Array<{ id: string }>,
      env: { HOME: path.dirname(home), CODEX_HOME: home }, platform: "linux",
      codexLogins: { list: () => ["team"], save: () => ({ ok: false, reason: "not_configured" }), activate: () => ({ ok: true }) },
      claudePrecedence: async () => ({ conflicts: [], checked: [], notChecked: [] }) });
    // Another switch of the home (a plain rig provider switch) holds it until released.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let holding!: () => void;
    const holds = new Promise<void>((resolve) => { holding = resolve; });
    const other = svc.switchAccount({ seat: SEAT, toAccount: "team", forceUnsafe: false }, {
      plan: (seat: string) => w.service.restartInPlace({ seatRef: seat, plan: true }),
      run: async () => { holding(); await held; return { ok: false, code: "seat_not_found", message: "held" } as never; } });
    await holds;
    const checkedAs: Array<string | undefined> = [];
    let takenBy: string | null = null;
    const seatRestart = {
      plan: async (seat: string, nodeId?: string) => {
        checkedAs.push(nodeId);
        const r = await w.service.restartInPlace({ seatRef: seat, plan: true, ...(nodeId !== undefined ? { nodeId } : {}) });
        // The plan's check, the apply's own plan, then the switch's first check, which passes; then, while the switch waits
        // for the home, the rig is archived and another rig named r, with the same member, takes the name. The other switch
        // then lets the home go.
        if (checkedAs.length === 3) {
          rigs.archiveRig(rigId);
          takenBy = rigs.createRig("r").id;
          const node = rigs.addNode(takenBy, "dev.codex", { runtime: "codex", cwd: "/work" });
          const registry = new SessionRegistry(w.db);
          registry.updateStatus(registry.registerSession(node.id, SEAT).id, "running");
          setTimeout(release, 0);
        }
        return r;
      },
      run: vi.fn(),
    };
    const request = { rig: "r", provider: "codex" as const, label: "team", includeOverrides: false, daemon: "host-a" };
    const planned = await svc.assignmentPlan(request, seatRestart);
    if (!planned.ok) throw new Error(planned.message);
    const applied = await svc.applyAssignment({ ...request, digest: planned.plan.digest, requestedBy: null }, { seatRestart });
    await other;
    if (!applied.ok) throw new Error(applied.message);
    // The switch's check and its check again after the wait both carry the selected node.
    expect(checkedAs).toEqual([undefined, undefined, w.node.id, w.node.id]);
    expect(seatRestart.run).not.toHaveBeenCalled();
    expect(w.calls).toEqual([]);
    const [result] = applied.report.results;
    expect(result).toMatchObject({ seat: SEAT, kind: "failed_before_effect" });
    expect(result!.detail).toBe(`seat_name_shared: "dev-codex@r" now names the seat in rig r (${takenBy}), not the one this restart was for; nothing was restarted.`);
    expect(result!.recovery).toBeUndefined();
  });
});

// #3766, the maintainer's round 3: the observer both restarters use after a stop that didn't complete. A link read in
// state Z (exited, not yet reaped) doesn't run; a row with no state read still counts; an empty read stays unknown.
describe("observeAfterStop (shared by the Claude and Codex restarts): zombies", () => {
  const tmux = { listPanes: async () => [{ id: "%1" }] } as never;
  const links = [{ pid: 10, startedAt: "s10" }, { pid: 11, startedAt: "s11" }];
  const row = (pid: number, state?: string) => ({ pid, ppid: 1, pgid: pid, executableName: "claude", command: "claude", startedAt: `s${pid}`, ...(state ? { state } : {}) });
  const observe = (rows: Array<Record<string, unknown>>) => observeAfterStop(tmux, () => rows as never, "dev@rig", "%1", links);
  it("every link a zombie, same pids and start times: exited", async () => {
    expect(await observe([row(10, "Z"), row(11, "Z")])).toEqual({ pane: "present", process: "exited", alive: [] });
  });
  it("a live link and a zombie: partial, naming only the live one", async () => {
    expect(await observe([row(10, "S"), row(11, "Z")])).toEqual({ pane: "present", process: "partial", alive: [10] });
  });
  it("live links, with or without a state read: running", async () => {
    expect(await observe([row(10, "R"), row(11, "S")])).toMatchObject({ process: "running", alive: [10, 11] });
    expect(await observe([row(10), row(11)])).toMatchObject({ process: "running", alive: [10, 11] });
  });
  it("an unreadable enumeration stays unknown", async () => {
    expect(await observe([])).toEqual({ pane: "present", process: "unknown", alive: [] });
    expect(await observeAfterStop(tmux, () => { throw new Error("ps failed"); }, "dev@rig", "%1", links)).toMatchObject({ process: "unknown" });
  });
});

// #4258, the maintainer's round 4, item 2: the final pane read through the real adapter's error classes. The adapter's
// list-panes answers an empty list when tmux can't be reached, so only a session positively absent reads gone.
describe("observeAfterStop through the real tmux adapter: a pane that couldn't be read isn't gone", () => {
  const links = [{ pid: 10, startedAt: "s10" }, { pid: 11, startedAt: "s11" }];
  const row = (pid: number, state?: string) => ({ pid, ppid: 1, pgid: pid, executableName: "claude", command: "claude", startedAt: `s${pid}`, ...(state ? { state } : {}) });
  const PANE = "%1|0|/w|80|24|1\n";
  /** list-panes and has-session answer as given; anything else answers empty. */
  const adapter = (listPanes: string | Error, hasSession: string | Error) => new RealTmuxAdapter(async (cmd: string) => {
    const answer = cmd.includes("list-panes") ? listPanes : cmd.includes("has-session") ? hasSession : "";
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const NO_SERVER = () => new Error("no server running on /tmp/tmux-1000/default");
  const NO_SOCKET = () => new Error("error connecting to /tmp/tmux-1000/default (No such file or directory)");
  const ABSENT = () => new Error("can't find session: =dev@rig");
  const pane = {
    present: () => adapter(PANE, ""),
    "another pane listed": () => adapter("%7|0|/w|80|24|1\n", ""),
    "confirmed absent": () => adapter(ABSENT(), ABSENT()),
    "no server": () => adapter(NO_SERVER(), NO_SERVER()),
    "socket unreachable": () => adapter(NO_SOCKET(), NO_SOCKET()),
    "empty list, then the session present": () => adapter("", ""),
    "empty list, then the probe denied": () => adapter("", new Error("error connecting to /tmp/tmux-1000/default (Permission denied)")),
  } as const;
  const expected = { present: "present", "another pane listed": "gone", "confirmed absent": "gone", "no server": "unknown",
    "socket unreachable": "unknown", "empty list, then the session present": "unknown", "empty list, then the probe denied": "unknown" } as const;
  const processes = { exited: [row(99)], running: [row(10), row(11)], "all zombie": [row(10, "Z"), row(11, "Z")], unknown: [] } as const;
  const processExpected = { exited: "exited", running: "running", "all zombie": "exited", unknown: "unknown" } as const;
  for (const [paneCase, make] of Object.entries(pane)) {
    for (const [processCase, rows] of Object.entries(processes)) {
      it(`pane ${paneCase}, process ${processCase}`, async () => {
        const seen = await observeAfterStop(make(), () => rows as never, "dev@rig", "%1", links);
        expect(seen).toMatchObject({ pane: expected[paneCase as keyof typeof expected], process: processExpected[processCase as keyof typeof processExpected] });
      });
    }
  }
});

// A seat started before OpenRig passed the override that leaves the person's conversation plugin out, in a home that
// names that plugin, gains the override on its first in-place restart. That's OpenRig's own launch flag, not drift.
describe("the conversation plugin override on an in-place restart", () => {
  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });
  const OFF = "plugins.openrig@openrig-app.enabled=false";
  const BASE = "-m gpt-5.5 -s workspace-write -c check_for_update_on_startup=false";
  function home(config: string): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inplace-conversation-plugin-")); roots.push(root);
    const dir = path.join(root, "codex");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "activity-relay.cjs"), "");
    fs.writeFileSync(path.join(dir, "config.toml"), config);
    return dir;
  }
  const NAMED = '[plugins."openrig@openrig-app"]\nenabled = true\n';

  it("restarts a seat started without it, gains it, and leaves the person's plugin entry as it is", async () => {
    const dir = home(NAMED);
    const w = world({ codexConfigHome: dir, runningArgs: `${BASE} resume ${TOKEN}` });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(w.launches[0]!.command).toContain(`-c '${OFF}'`);
    // The restart's own managed-config step writes OpenRig's block as any launch does; the person's entry stays on.
    const plugins = (parseToml(fs.readFileSync(path.join(dir, "config.toml"), "utf8")) as { plugins?: Record<string, unknown> }).plugins;
    expect(plugins?.["openrig@openrig-app"]).toEqual({ enabled: true });
  });

  it("an override already passed is no change; another value of that key still refuses", async () => {
    expect(await world({ codexConfigHome: home(NAMED), runningArgs: `${BASE} -c ${OFF} resume ${TOKEN}` }).service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ ok: true });
    expect(await world({ codexConfigHome: home(NAMED), runningArgs: `${BASE} -c plugins.openrig@openrig-app.enabled=true resume ${TOKEN}` })
      .service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["config plugins.openrig@openrig-app.enabled"] } });
  });

  it.each([["started before this change", ""], ["launched with the flag", ` -c ${OFF}`]])(
    "a plugin named only in the seat's profile file: a seat %s restarts in place with the flag", async (_label, flag) => {
      const dir = home('[plugins."openrig-core@openrig"]\nenabled = true\n');
      fs.writeFileSync(path.join(dir, "work.config.toml"), NAMED);
      const w = world({ codexConfigHome: dir, savedProfile: "work", runningArgs: `-m gpt-5.5 -p work -c check_for_update_on_startup=false${flag} resume ${TOKEN}` });
      expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true });
      expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
      expect(w.launches[0]!.command).toContain(`-c '${OFF}'`);
    });

  it("the restart reports what the relaunch can't establish, such as an older Codex", async () => {
    const plan = await world({ codexConfigHome: home(NAMED), codexVersion: "0.150.1", runningArgs: `${BASE} resume ${TOKEN}` })
      .service.restartInPlace({ seatRef: SEAT, plan: true });
    expect(plan).toMatchObject({ ok: true, warnings: [expect.stringContaining("Codex 0.150.1 can't leave your conversation plugin openrig@openrig-app out of this seat")] });
  });
});

// A floor seat started before OpenRig named the person as its Codex approvals reviewer gains that flag on its first
// in-place restart: it's OpenRig's own launch flag, not drift. Another reviewer on the running Codex still refuses.
describe("the approvals reviewer on an in-place restart", () => {
  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });
  const REVIEWER = 'approvals_reviewer="user"';
  const BASE = "-m gpt-5.5 -s workspace-write -c check_for_update_on_startup=false";
  function home(config = ""): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "inplace-reviewer-")); roots.push(root);
    const dir = path.join(root, "codex");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "activity-relay.cjs"), "");
    fs.writeFileSync(path.join(dir, "config.toml"), config);
    return dir;
  }

  it("restarts a floor seat started without it, and the relaunch names the person", async () => {
    const w = world({ codexConfigHome: home(), runningArgs: `${BASE} resume ${TOKEN}` });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true })).toMatchObject({ ok: true });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(w.launches[0]!.command).toContain(`-c '${REVIEWER}'`);
  });

  it("a reviewer already passed is no change; another reviewer on the running Codex still refuses", async () => {
    expect(await world({ codexConfigHome: home(), runningArgs: `${BASE} -c ${REVIEWER} resume ${TOKEN}` }).service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ ok: true });
    expect(await world({ codexConfigHome: home(), runningArgs: `${BASE} -c approvals_reviewer="auto_review" resume ${TOKEN}` })
      .service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["config approvals_reviewer"] } });
  });

  it("a seat whose Codex config names a reviewer restarts without the flag", async () => {
    const w = world({ codexConfigHome: home('approvals_reviewer = "auto_review"\n'), runningArgs: `${BASE} resume ${TOKEN}` });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: true, outcome: "restarted_account_unverified" });
    expect(w.launches[0]!.command).not.toContain("approvals_reviewer");
  });

  it("a seat running with the person as reviewer whose Codex config now names one is refused, not relaunched under the config's", async () => {
    const w = world({ codexConfigHome: home('approvals_reviewer = "auto_review"\n'), runningArgs: `${BASE} -c ${REVIEWER} resume ${TOKEN}` });
    expect(await w.service.restartInPlace({ seatRef: SEAT, plan: true }))
      .toMatchObject({ ok: false, code: "settings_drift", detail: { differs: ["config approvals_reviewer"] } });
    expect(await w.service.restartInPlace({ seatRef: SEAT, reason: "new account" })).toMatchObject({ ok: false, code: "settings_drift" });
    expect(w.launches).toEqual([]);
  });
});
