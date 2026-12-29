import { readNamedSessionCommand } from "./session-pane-lookup.js";
import { codexEnvelopeArgs, codexResumeEnvelopeArgs, type CodexPermissionEnvelope } from "../domain/codex-rebuild-permissions.js";
import { codexMemberEnvelope, codexMemberLaunch, observeCodexEnvelope, readProfileFingerprint, runningSeatPermissions, withSeatGitDirs, type CodexMemberPermissions, type CodexProfileObservation, type ProfileFingerprint } from "../domain/codex-member-permissions.js";
import { codexRetiredUntrusted, codexReviewerArg, codexUntrustedRetiredRefusal, type CodexLaunchApproval } from "../domain/codex-approvals.js";
import { codexPolicyWarning, resolveCodexFilesystemHome, verifyCodexFilesystemPolicy, type CodexFilesystemDecision, type CodexFilesystemVerifier } from "../domain/codex-filesystem-preflight.js";
import { operationalLaunchArg } from "./kernel-authority.js";
import nodePath from "node:path";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { resolveCodexCommand } from "../domain/windows-provider-command.js";
import { prepareWindowsJobProcess } from "../domain/windows-job-process.js";
import { createRequire } from "node:module";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import Database from "better-sqlite3";
import { readNativeProcessLaunches } from "../domain/native-process-arguments.js";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { isMissingTmuxServer, type TmuxAdapter } from "./tmux.js";
import { tmuxAttachCommand } from "./tmux-server.js";
import { SeatLaunchRefusalError, type SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import { codexPostureArg } from "./yolo-mode.js";
import type {
  RuntimeAdapter, NodeBinding, ResolvedStartupFile,
  InstalledResource, ProjectionResult, StartupDeliveryResult, ReadinessResult, ReadinessOptions,
  HarnessLaunchResult,
} from "../domain/runtime-adapter.js";
import type { GuidanceChoice } from "../domain/runtime-adapter.js";
import { recordCodexGuidanceWrite } from "../domain/codex-guidance-budget.js";
// Type-only — keeps the profile-preflight module's dynamic import lazy for
// production (no runtime import cost from this line).
import type { CodexProfileProbeResult } from "../domain/codex-profile-preflight.js";
import { resolveConcreteHint } from "../domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../domain/projection-planner.js";
import { observeCodexSandbox, type AppliedLaunchObservation } from "../domain/permission-drift.js";
import { insideMissingFolder } from "../domain/cwd-resolution.js";
import {
  defaultResolveHomeDirByPid,
  CodexThreadIdResolver,
  lstartToMinTs,
  readCodexThreadIdFromCandidateHomes,
  type ResolveHomeDirByPid,
} from "../domain/codex-thread-id.js";
import { assessNativeResumeProbe, buildCodexResumeCore, codexNonLoginShellArg, hasCodexUpdateHeader, type NativeResumeProbeResult } from "../domain/native-resume-probe.js";
import { unknownDaemonSupportMessage, type CodexDaemonSupportDetector } from "../domain/codex-daemon-support.js";
import { CODEX_NETWORK_DEFAULT_OVERRIDE, codexNetworkDefaultApplies, codexNetworkDefaultArg, readCodexGuidanceIfNeeded, type CodexNetworkDefaultReader } from "../domain/codex-network-default.js";
import { resolveCodexGitAddDirs, type CodexGitAddDirResolver } from "../domain/codex-git-add-dirs.js";
import {
  findManagedBlocks, isPerSeatRoleGuidance, managedBlockBodyMatches, managedBlockText, perSeatRoleSkipWarning,
  trackGuidanceWrites, type ManagedBlockMergeFsOps,
} from "../domain/managed-blocks.js";
import { writeManagedGuidanceBlock, type ManagedBlockRecords } from "../domain/managed-block-records.js";
import { excludeNewGeneratedFiles } from "../domain/generated-file-hygiene.js";
import { codexQueueStateRoot, codexTeamWorkspaceRoots, type PrepareCodexSeatFolder, type PrepareCodexTeamWorkspace } from "../domain/codex-team-workspace.js";
import {
  codexLaunchVersionFact,
  codexPrereleaseNote,
  codexResumeKeepsSavedRoots,
  unknownCodexVersionAddDirWarning,
  type CodexVersionDetector,
  type CodexVersionProbeResult,
} from "../domain/codex-version.js";
import {
  codexForkEnvelopeWarning,
  codexForkNetworkWarning,
  codexForkProfileRefusal,
  codexForkProfileTableNote,
  CODEX_FORK_PROFILE_STOP,
  codexForkRootsWarning,
  codexOmittedRootsWarning,
  codexRequestedPolicy,
  codexResumePolicyWarning,
  inspectCodexThreadSavedRoots,
  type CodexConfiguredWorkspaceWrite,
  type CodexThreadSavedRoots,
} from "../domain/codex-thread-roots.js";
import { shellQuote } from "./shell-quote.js";
import { readOwnedCodexRecord, writeOwnedCodexRecord } from "../domain/codex-owned-plugin-trust.js";
import { codexHomeChangeId, lineChanges, type CodexHomeAdditions, type CodexHomeItem } from "../domain/codex-home-additions.js";
import { resourceDirectoryPath, resourceIdFromDirectoryName } from "../domain/resource-directory-name.js";
import { isGitMetadataPath } from "../domain/resource-file-path.js";
import { execRuntimeProbe } from "./runtime-probe-exec.js";
import { withoutTmuxCredentialEnv } from "./tmux-credential-env.js";
import { resolveReadinessTimeoutMs } from "../domain/readiness-timeout.js";
import type { SettingsStore } from "../domain/user-settings/settings-store.js";
import {
  CODEX_CONVERSATION_PLUGIN_KEY, CODEX_CONVERSATION_PLUGIN_OFF, CODEX_CORE_MARKETPLACE, CODEX_CORE_PLUGIN, CODEX_CORE_PLUGIN_KEY,
  CODEX_MARKETPLACE_MANIFEST_PATH, codexConversationPluginPlan, codexCoreMarketplaceManifest, codexCorePluginEnablement,
  codexReadableConfigLayers, recordedMarketplaceSource, userLayerEnablesCorePlugin,
  type CodexConfigLayerRead, type CodexVisibleLayer,
} from "../domain/codex-core-plugin-install.js";

/** One Codex seat as OpenRig records it: its node and the tmux session its binding names (null when unbound). */
export interface CodexSeatRecord { nodeId: string; tmuxSession: string | null }

/** Runs Codex's own CLI with the daemon's CODEX_HOME; tests inject a recorder. */
export type CodexCliRunner = (args: string[], env: NodeJS.ProcessEnv) => Promise<{ status: number | null; stdout: string; stderr: string }>;

export const defaultCodexCli: CodexCliRunner = async (args, env) => {
  let selected: ReturnType<typeof resolveCodexCommand>;
  let job: ReturnType<typeof prepareWindowsJobProcess> | undefined;
  try {
    selected = resolveCodexCommand(env);
    if (process.platform === "win32") job = prepareWindowsJobProcess(selected.command, [...selected.prefix, ...args], { env });
  } catch (error) { return { status: null, stdout: "", stderr: (error as Error).message }; }
  try {
    return await new Promise((resolve) => {
      execFile(job?.file ?? selected.command, job?.args ?? [...selected.prefix, ...args],
        { env, ...job?.options, windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
          ...(job ? { killSignal: "SIGKILL" as const } : {}) }, (error, stdout, stderr) => {
          const status = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : null) : 0;
          // A spawn failure has no exit code: keep its message as the reason.
          const err = String(stderr ?? "");
          resolve({ status, stdout: String(stdout ?? ""), stderr: err.trim() || !error ? err : error.message });
        });
    });
  } finally { job?.dispose(); }
};

/** The environment for the Codex CLI child OpenRig runs itself (plugin marketplace/add): the daemon's own
 *  credentials — bearer, activity-hook, relay and Slack tokens — have no business reaching it. Codex's own
 *  config is located through CODEX_HOME, and a launch PATH override still wins. */
export function codexPluginChildEnv(
  base: Record<string, string | undefined>,
  opts: { codexHome: string; launchPath?: string | null },
): NodeJS.ProcessEnv {
  return {
    ...withoutTmuxCredentialEnv(base),
    CODEX_HOME: opts.codexHome,
    ...(opts.launchPath ? { PATH: opts.launchPath } : {}),
  };
}

// Codex's hook trust recipe (the key and hash Codex records for a trusted hook), kept in one script.
const codexHookTrust = createRequire(import.meta.url)("../../assets/plugins/openrig-core/hooks/scripts/codex-hook-trust.cjs") as {
  computeCodexHookTrust(event: string, input: CodexHookTrustInput): { key: string; hash: string };
  codexHookHash(eventLabel: string, handler: { command: string; timeoutSec: number; matcher?: string | null; statusMessage?: string | null }): string;
};

import { listNativeProcesses, listNativeProcessesOrThrow, observeCodexPaneProcess, observeCodexForkProcess, verifyCodexPaneProcess, verifyPaneIdleShell, type NativeProcessRow } from "../domain/native-process-lineage.js";
import { codexPluginContentHash, shippedCodexPluginContentHash, planOwnedCodexContentApproval, readOwnedCodexApproval, recordOwnedCodexApproval, type OwnedApproval } from "../domain/codex-owned-plugin-trust.js";
import { platformPluginFile } from "../domain/windows-claude-plugin-hooks.js";
import { recordUnchangedSeatSkillFollowing, recordSeatSkillFollowing, recordSeatSkillWrite, seatPluginSkillsLossNote, seatProjectionComplete, seatSkillWriteRefusal, SEAT_SKILLS_BOOTSTRAP_BLOCK_ID } from "../domain/seat-skill-storage.js";
import { findTomlTable, opensTomlTable, parseTomlRoot, tomlArrayTableHeaderPath, tomlDefines, tomlTableHeaderPath } from "../domain/toml-tables.js";
import type { CodexConfigChanges } from "../domain/codex-config-changes.js";
import { CODEX_TOOL_HOOKS_RESOURCE, CODEX_TOOL_HOOK_LABEL, OPENRIG_ACTIVITY_HOOK_EVENTS, codexToolHookRecordPath, parseCodexToolHookRecord, parseCodexToolHooks, planCodexToolHooks, withoutDeclaredToolHooks, type CodexToolHook, type ToolHookEventPlan } from "../domain/codex-tool-hooks.js";

// Shared by all probes of ONE launch, never reset by a delayed screen or an
// ambiguous transport result. A separately requested launch gets a new attempt.
interface UpdatePromptAttempt {
  handled: boolean;
  failure?: Extract<HarnessLaunchResult, { ok: false }>;
  /** Reporting only: the latest screen the helper itself captured and classified, in capture order, so a report can
   *  name it rather than an older capture. `beforeInput` marks a screen the helper then sent (or tried to send) its key
   *  to, with no later capture. Never read by a polling or recovery decision. */
  observed?: { probe: NativeResumeProbeResult; paneContent: string; beforeInput?: true };
  /** Reporting only: whether the helper sent the update prompt's skip key on this launch, and how that send came out. */
  skipKey?: "sent" | "failed";
}

type CodexProcess = NativeProcessRow;

/** What Codex reads a seat's config files for: its Codex home, its folder and its selected profile (trimmed). */
type CodexConfigSeat = { home: string; cwd: string; profile?: string };

/** What a running Codex was launched with that a launch would otherwise decide by probing (the network
 *  reader, the --no-daemon support probe) or by preparing directories (add-dirs). A relaunch that must keep the
 *  running Codex's effective settings takes these from its argv instead. */
export interface RunningCodexLaunch {
  /** Its `permissions=` config override, when it runs a filesystem envelope. */
  permissionsConfig?: string;
  networkOverride: boolean;
  daemonOptOut: boolean;
  /** Whether it was launched with tool commands in a non-login shell (`allow_login_shell=false`). */
  nonLoginShell: boolean;
  addDirs: string[];
}

interface PreparedCodexLaunch {
  ok: true;
  model: string | undefined;
  modelArg: string;
  effort: string | undefined;
  effortArg: string;
  profile: string | undefined;
  appliedLaunch: AppliedLaunchObservation;
  postureArg: string;
  queueStateDirArg: string;
  /** The git metadata `--add-dir`s, the same for fresh, resume and fork; empty for a rebuild or a provably read-only profile. */
  gitDirArg: string;
  /** The seat's own topology folder (its LEARNED.md and recap) as an `--add-dir`, under the same rules as the git dirs. */
  seatFolderArg: string;
  /** Codex >= 0.178.0 restores each thread's saved writable roots on resume and refuses `--add-dir` on resume and fork
   *  (and on fork, sandbox_workspace_write overrides too) (#5016). */
  omitResumeAddDirs: boolean;
  /** Resolved Codex version probe result for this launch's binary and environment. */
  codexVersionResult: CodexVersionProbeResult;
  /** Expected `--add-dir` roots for this launch, before any >= 0.178.0 omission. */
  expectedAddDirs: string[];
  /** A nonempty `sandbox_workspace_write.writable_roots` list a >= 0.178.0 resume emits, which replaces the saved roots. */
  explicitResumeRoots?: string[];
  /** True when a >= 0.178.0 resume left out an envelope's empty `writable_roots`, so Codex restores the saved roots. */
  omittedDefaultWritableRoots?: boolean;
  /** True when a resume's workspace-write envelope has no writable roots of its own, on any Codex: 0.178.0 and later
   *  take that as the key left out, older Codex as `writable_roots=[]`. Only the form changes across that boundary. */
  envelopeRootsEmpty?: boolean;
  /** Whether `-c sandbox_workspace_write.network_access=true` was emitted for this launch. */
  keptNetworkArg: boolean;
  /** Deferred `retainedExpectedAddDirs` update, applied only once the launch command is dispatched. */
  commitRetainedAddDirs?: () => void;
  /** A >= 0.178.0 plain-floor fork left out the network-on override Codex refuses there. */
  forkNetworkLeftOut?: boolean;
  /** A >= 0.178.0 workspace-write envelope fork left out its sandbox_workspace_write fields, and what Codex's own
   *  configuration gives the fork instead (or why that couldn't be read). */
  forkEnvelope?: {
    policy: Extract<CodexPermissionEnvelope["sandboxPolicy"], { type: "workspace-write" }>;
    configured: { ok: true; values: CodexConfiguredWorkspaceWrite } | { ok: false; reason: string };
  };
  daemonOptOut: boolean;
  daemonArg: string;
  networkArg: string;
  /** Keeps OpenRig's command folder on the PATH of the seat's tool commands; see codexNonLoginShellArg. */
  loginShellArg: string;
  /** What the launch's plugin setup reports to the launch's result: an openrig-core install that waits (#3385). */
  warnings: string[];
  /** What the launch can't establish about leaving the person's conversation plugin out (also in `warnings`). */
  pluginNotes: string[];
}

export interface CodexAdapterFsOps {
  readFile(path: string): string;
  /** Both raw operations are required when projecting verbatim resource payloads. */
  readBytes?(path: string): Buffer;
  copyFile?(source: string, destination: string): void;
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  listFiles?(dirPath: string): string[];
  /** Source file permission bits (for mode-preserving projection). Optional: mode preservation is a no-op if absent. */
  statMode?(path: string): number;
  /** Apply permission bits to a file (for mode-preserving projection). Optional: no-op if absent. */
  chmod?(path: string, mode: number): void;
  homedir?: string;
  /** Whether a folder is there (cwd-resolution's folderPresent), to leave a missing seat folder uncreated. Optional: a
   *  folder reads as present if absent. */
  folderPresent?(path: string): boolean;
}

/** #1524 (b): what Codex's own records say about one process's conversation: its thread id, or why none was read
 *  (a capture diagnostic such as `no_log_row`, `no_cli_thread`, `ambiguous_threads` or `sqlite_unreadable`). */
export type CodexResumeEvidence = { threadId: string; reason?: undefined } | { threadId?: undefined; reason: string };

// How long a guidance choice's version probe stays the launch's own: that launch follows it at once (#5016).
const GUIDANCE_VERSION_HANDOFF_MS = 60_000;

// The managed resume check's poll window: a quick phase, then an extended one for a slow boot.
const RESUME_QUICK_ATTEMPTS = 6;
const RESUME_EXTENDED_ATTEMPTS = 24;
const RESUME_QUICK_SLEEP_MS = 200;
const RESUME_EXTENDED_SLEEP_MS = 500;

/**
 * Codex runtime adapter. Projects resources to .agents/ targets (preserving
 * existing Codex filesystem contract) and delivers startup files.
 */
export class CodexRuntimeAdapter implements RuntimeAdapter {
  readonly runtime = "codex";
  private tmux: TmuxAdapter;
  private seatLaunchEnvironment?: SeatLaunchEnvironment;
  private fs: CodexAdapterFsOps;
  private listProcesses: () => CodexProcess[] | Promise<CodexProcess[]>;
  /** What a poll's ObservationPass shares: the same listing, but a failure rejects (an empty array reads as success). */
  private listProcessesShared: () => CodexProcess[] | Promise<CodexProcess[]>;
  private readThreadIdByPid: (pid: number, identity?: string, home?: string) => Promise<string | undefined> | string | undefined;
  private readResumeEvidence: (pid: number, identity: string, home?: string) => Promise<CodexResumeEvidence> | CodexResumeEvidence;
  private resumeProofWindowMs: number;
  private readinessSettings?: Pick<SettingsStore, "resolveOne">;
  private sleep: (ms: number) => Promise<void>;
  private resolveHomeDirByPid: ResolveHomeDirByPid;
  private codexHome?: string;
  /** A seat's own CODEX_HOME from its member or rig `env:`, when it declares one. */
  private seatHome?: (nodeId: string, ignoreAccountHome?: boolean) => string | undefined;
  /** One thread-id resolver per Codex home its seats use, the daemon's included. */
  private threadResolvers = new Map<string, CodexThreadIdResolver>();
  private launchPath?: string;
  // Housekeeping B1 fixback (guard-blocking, arch HK-AR-1 = whole-probe DI):
  // the Codex profile-LOAD probe is an injectable dep in the adapter's
  // established optional-deps shape. Default = the REAL probe
  // (defaultProfilePreflight, module-private); tests inject a controlled probe
  // so no real codex subprocess runs. Contract not weakened — production uses
  // the real probe by default.
  private verifyProfilePreflight: (profile: string, cwd?: string, home?: string) => Promise<CodexProfileProbeResult>;
  private profileFingerprint: (path: string) => Promise<ProfileFingerprint>;
  private verifyFilesystemPolicy: CodexFilesystemVerifier;
  // A handover checks the exact binding before retiring its predecessor. Consume
  // that result once at dispatch, rather than repeat a refusal after cutover.
  private filesystemPreflight = new WeakMap<NodeBinding, CodexFilesystemDecision>();
  private forkPolicyPreflight = new WeakMap<NodeBinding, { forkParentId: string; codexVersionResult: CodexVersionProbeResult }>();
  /** A guidance choice's version probe, handed to the launch that follows it for the same seat and binary (#5016). */
  private guidanceVersion = new Map<string, { key: string; at: number; result: CodexVersionProbeResult }>();
  // #69: whether the installed Codex supports --no-daemon. Startup wires the real probe;
  // absent (unit tests, other embedders) keeps the existing invocation unchanged.
  private detectDaemonSupport?: CodexDaemonSupportDetector;
  // #275: Codex's own answer on whether the plain floor may get network access. Startup wires the
  // real reader; absent keeps every invocation unchanged.
  private readNetworkDefault?: CodexNetworkDefaultReader;
  // launch.codex_login_shell: true keeps Codex's own login shells for tool commands. Absent: off.
  private codexLoginShell?: () => boolean;
  // Issue #121: git metadata dirs for the `--add-dir`s of fresh, resume and fork (a linked worktree's `.git` is a file).
  // Default = the real resolver; tests may inject a controlled one.
  private resolveGitAddDirs: CodexGitAddDirResolver;
  // The seat's own topology folder for the `--add-dir`s of fresh, resume and fork. Absent: none is added.
  private prepareSeatFolder?: PrepareCodexSeatFolder;
  private prepareTeamWorkspace?: PrepareCodexTeamWorkspace;
  private resolveManagedConfigSettings?: () => Promise<{ enabled: boolean; codexVersion?: string }>;
  private resolveHooksEnabled?: () => Promise<boolean>;
  private detectCodexVersion?: CodexVersionDetector;
  /** Expected `--add-dir` roots retained per seat across flagless Codex >= 0.178.0 restarts (#5016). */
  /** The roots a seat's last relaunch kept, by where they came from (#5016): when one part's discovery can't be read, that part
   *  keeps its own last-known roots and the others use their current ones. Roots taken from a running Codex's own --add-dir
   *  flags carry no source (`observed`). */
  private retainedExpectedAddDirs = new Map<string, { queue: string[]; git: string[]; seat: string[]; observed: string[] }>();
  private pendingRetainedAddDirs = new Map<string, () => void>();
  // OPR.0.4.1.10 FR-B — absolute path to the daemon's own staged activity-relay.cjs,
  // resolved by startup under OPENRIG_HOME. Used by ensureCodexActivityHooks
  // (FR-A) to write config-layer [hooks] command entries that are cwd-independent and
  // version-matched to the running daemon (NOT ${PLUGIN_ROOT}, NOT a per-cwd copy).
  private activityRelayPath?: string;
  // The vendored openrig-core plugin directory, resolved when the install step runs (vendoring happens at startup).
  private resolveCorePluginDir?: () => string | undefined;
  /** skills.core_leave_out: skills this machine keeps out of its vendored openrig-core (the vendor service leaves them out). */
  private resolveCoreLeaveOut?: () => readonly string[];
  // Whether a node's resolved plugin selection includes openrig-core (the test that also gives it OPENRIG_SEAT_PROJECT_DIR).
  private resolveCorePluginSelected?: (nodeId: string) => boolean;
  // #3385: the Codex seats OpenRig records, for the check that holds an openrig-core upgrade while one runs in that home.
  private listCodexSeats?: () => CodexSeatRecord[] | Promise<CodexSeatRecord[]>;
  private readCodexHomes: (pids: number[]) => ReadonlyMap<number, string> | Promise<ReadonlyMap<number, string>>;
  private runCodexCli: CodexCliRunner;
  // One Codex config.toml per adapter: launches, the boot step and resume all write it (and Codex's install writes it too),
  // so each of those runs its whole setup under this one lock, one after another.
  private configLock: Promise<unknown> = Promise.resolve();
  private codexSystemConfigDir: string;
  /** #875: the managed guidance blocks a fresh launch's startup queued for its developer instructions, per tmux session,
   *  with the AGENTS.md each was refreshed in (#4247). */
  private launchInstructions = new Map<string, Map<string, { content: string; targetPath: string }>>();
  /** #5208: the tool hooks each seat's last projection declared, for the new launch that follows it to write under the config
   *  lock. A resume (an exact restore, an in-place restart) drops them and leaves the written hooks alone. */
  private declaredToolHooks = new Map<string, { hooks: CodexToolHook[]; problems: string[] }>();
  /** #3039: per tmux session, the block ids its last launch's developer instructions held. */
  private sentLaunchGuidance = new Map<string, string[]>();
  /** #2456: OpenRig's record of what it last wrote in each managed guidance block (startup wires the daemon's). */
  private managedBlockRecords: ManagedBlockRecords | undefined;
  /** What OpenRig writes to a Codex config, held for the person's conversation (startup wires the daemon's). */
  private configChanges?: CodexConfigChanges;
  /** Makes a seat's Codex home ready before Codex runs or OpenRig writes there (OpenRig's own Codex home); says why not. */
  private prepareSeatHome?: (home: string) => string | undefined;

  /** Build the Codex launch adapter with injectable filesystem, process, and CLI seams for isolated checks. */
  constructor(deps: {
    tmux: TmuxAdapter;
    seatLaunchEnvironment?: SeatLaunchEnvironment;
    fsOps: CodexAdapterFsOps;
    listProcesses?: () => CodexProcess[] | Promise<CodexProcess[]>;
    readThreadIdByPid?: (pid: number, identity?: string, home?: string) => Promise<string | undefined> | string | undefined;
    /** #1524 (b): the conversation Codex's own records name for one process (pid and start time), or why none
     *  could be read. Default: the identity-gated thread reader for the launched process. */
    readResumeEvidence?: (pid: number, identity: string, home?: string) => Promise<CodexResumeEvidence> | CodexResumeEvidence;
    /** The managed resume check's whole window in ms. Default: the existing poll window (tests shorten it). */
    resumeProofWindowMs?: number;
    readinessSettings?: Pick<SettingsStore, "resolveOne">;
    resolveHomeDirByPid?: ResolveHomeDirByPid;
    sleep?: (ms: number) => Promise<void>;
    activityRelayPath?: string;
    /** Explicit CODEX_HOME; absent preserves the legacy OS/PID home behavior. */
    codexHome?: string;
    /** A seat's own CODEX_HOME (an absolute path its member or rig `env:` declares). It wins over `codexHome` for that seat. */
    seatHome?: (nodeId: string, ignoreAccountHome?: boolean) => string | undefined;
    /** Match the daemon's prerequisite probe even if the pane's login shell rewrites PATH. */
    launchPath?: string;
    verifyProfilePreflight?: (profile: string, cwd?: string, home?: string) => Promise<CodexProfileProbeResult>;
    /** The setter's optional profile hash; defaults to a bounded, non-blocking read. */
    profileFingerprint?: (path: string) => Promise<ProfileFingerprint>;
    verifyFilesystemPolicy?: CodexFilesystemVerifier;
    detectDaemonSupport?: CodexDaemonSupportDetector;
    readNetworkDefault?: CodexNetworkDefaultReader;
    codexLoginShell?: () => boolean;
    resolveGitAddDirs?: CodexGitAddDirResolver;
    /** The seat's own topology folder, ready to write (its LEARNED.md and recap). Absent: no seat folder is added. */
    prepareSeatFolder?: PrepareCodexSeatFolder;
    prepareTeamWorkspace?: PrepareCodexTeamWorkspace;
    /** Resolves the hooks setting and Codex version that ensureManagedConfig applies. Absent: no managed config write. */
    resolveManagedConfigSettings?: () => Promise<{ enabled: boolean; codexVersion?: string }>;
    /** Whether runtime.codex.hooks_enabled is on, without resolving the Codex version. Absent: nothing is stripped. */
    resolveHooksEnabled?: () => Promise<boolean>;
    /** Probes the Codex version using the seat's own launch binary, wrapper, PATH, CODEX_HOME, and cwd (#5016). */
    detectCodexVersion?: CodexVersionDetector;
    /** The vendored openrig-core directory. Absent: the plugin is never installed into Codex. */
    resolveCorePluginDir?: () => string | undefined;
    resolveCoreLeaveOut?: () => readonly string[];
    /** Whether the node's resolved plugin selection includes openrig-core. Absent: no launch ever installs it. */
    resolveCorePluginSelected?: (nodeId: string) => boolean;
    /** #3385: every Codex seat OpenRig records, with its bound tmux session. Absent: no seat holds an upgrade. */
    listCodexSeats?: () => CodexSeatRecord[] | Promise<CodexSeatRecord[]>;
    /** The running processes' homes, not their next-launch selections. Missing values remain unknown. */
    readCodexHomes?: (pids: number[]) => ReadonlyMap<number, string> | Promise<ReadonlyMap<number, string>>;
    runCodexCli?: CodexCliRunner;
    /** Where Codex's system and legacy managed config files live (default /etc/codex). */
    codexSystemConfigDir?: string;
    /** #2456: with it, every guidance block this adapter writes is checked against the record and recorded; absent, the
     *  plain merge, as before. */
    managedBlockRecords?: ManagedBlockRecords;
    /** Records what OpenRig writes to a Codex config, for the person's conversation to hear. Absent: nothing is recorded. */
    configChanges?: CodexConfigChanges;
    /** Makes a Codex home ready before a Codex start or a config write there: OpenRig's own Codex home, which must exist
     *  before Codex runs in it. Returns why it couldn't, for the start's result; any other home is left alone. Absent:
     *  nothing is prepared. */
    prepareSeatHome?: (home: string) => string | undefined;
  }) {
    this.prepareSeatHome = deps.prepareSeatHome;
    this.managedBlockRecords = deps.managedBlockRecords;
    this.configChanges = deps.configChanges;
    this.resolveCorePluginDir = deps.resolveCorePluginDir;
    this.resolveCoreLeaveOut = deps.resolveCoreLeaveOut;
    this.resolveCorePluginSelected = deps.resolveCorePluginSelected;
    this.listCodexSeats = deps.listCodexSeats;
    this.readCodexHomes = deps.readCodexHomes ?? readRunningCodexHomes;
    this.runCodexCli = deps.runCodexCli ?? defaultCodexCli;
    this.codexSystemConfigDir = deps.codexSystemConfigDir ?? "/etc/codex";
    this.tmux = deps.tmux;
    this.resolveManagedConfigSettings = deps.resolveManagedConfigSettings;
    this.resolveHooksEnabled = deps.resolveHooksEnabled;
    this.detectCodexVersion = deps.detectCodexVersion;
    this.prepareTeamWorkspace = deps.prepareTeamWorkspace;
    this.prepareSeatFolder = deps.prepareSeatFolder;
    this.seatLaunchEnvironment = deps.seatLaunchEnvironment;
    this.fs = deps.fsOps;
    this.codexHome = deps.codexHome;
    this.seatHome = deps.seatHome;
    this.profileFingerprint = deps.profileFingerprint ?? readProfileFingerprint;
    this.verifyFilesystemPolicy = deps.verifyFilesystemPolicy ?? verifyCodexFilesystemPolicy;
    this.launchPath = deps.launchPath;
    this.detectDaemonSupport = deps.detectDaemonSupport;
    this.readNetworkDefault = deps.readNetworkDefault;
    this.codexLoginShell = deps.codexLoginShell;
    this.resolveGitAddDirs = deps.resolveGitAddDirs ?? resolveCodexGitAddDirs;
    this.activityRelayPath = deps.activityRelayPath;
    this.listProcesses = deps.listProcesses ?? defaultListProcesses;
    this.listProcessesShared = deps.listProcesses ?? defaultListProcessesOrThrow;
    this.resolveHomeDirByPid = deps.resolveHomeDirByPid ?? defaultResolveHomeDirByPid;
    // A seat with its own CODEX_HOME logs its threads there, so each read names the home it searches.
    this.readThreadIdByPid = deps.readThreadIdByPid ?? ((pid, identity, home) => identity === undefined
      ? this.readThreadIdFromLogs(pid, home) : this.threadResolverFor(home).resolveForkChild(pid, identity));
    // A just-launched resume may log only inside its start second, so this reads like a fork child's ("by-process").
    this.readResumeEvidence = deps.readResumeEvidence ?? (deps.readThreadIdByPid
      ? async (pid, identity, home) => {
        const threadId = (await deps.readThreadIdByPid!(pid, identity, home))?.trim();
        return threadId ? { threadId } : { reason: "no_log_row" };
      }
      : async (pid, identity, home) => {
        let reason: string | undefined;
        const threadId = (await this.threadResolverFor(home).resolveForkChild(pid, identity, (d) => { reason = d.reason; }))?.trim();
        return threadId ? { threadId } : { reason: reason ?? "no_log_row" };
      });
    this.resumeProofWindowMs = deps.resumeProofWindowMs ?? RESUME_QUICK_ATTEMPTS * RESUME_QUICK_SLEEP_MS + RESUME_EXTENDED_ATTEMPTS * RESUME_EXTENDED_SLEEP_MS;
    this.readinessSettings = deps.readinessSettings;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.verifyProfilePreflight = deps.verifyProfilePreflight ?? ((profile, cwd, home) => {
      const selected = home ?? this.codexHome;
      return defaultProfilePreflight(profile, { cwd, codexHome: selected, launchPath: this.launchPath });
    });
  }

  /** The home a seat's Codex uses: its own from its member or rig `env:`, else the daemon's explicit CODEX_HOME. Undefined
   *  keeps the legacy OS/PID home behavior. */
  private homeFor(binding: { nodeId?: string; accountHome?: string | null; codexPermissions?: NodeBinding["codexPermissions"] } | undefined): string | undefined {
    const selected = this.ownHome(binding) ?? this.codexHome;
    return binding?.codexPermissions && "filesystem" in binding.codexPermissions
      ? selected ?? resolveCodexFilesystemHome(undefined, this.fs.homedir) : selected;
  }

  /** Only the seat's own CODEX_HOME, undefined when it declares none. Probes and readers get it as an extra argument
   *  only when it's set, so a seat without one calls them exactly as before. */
  private ownHome(binding: { nodeId?: string; accountHome?: string | null } | undefined): string | undefined {
    return binding?.accountHome ?? (binding?.nodeId ? this.seatHome?.(binding.nodeId, binding.accountHome === null) : undefined);
  }

  private ownHomeCommandOpt(binding: NodeBinding): { codexHome?: string } {
    const own = binding.codexPermissions && "filesystem" in binding.codexPermissions ? this.homeFor(binding) : this.ownHome(binding);
    return own ? { codexHome: own } : {};
  }

  private ownHomeOpt(binding: { nodeId?: string; accountHome?: string | null }): { home?: string } {
    const own = this.ownHome(binding);
    return own ? { home: own } : {};
  }

  /** A thread id read for this seat's process, in the seat's own home when it declares one. */
  private readThreadIdForSeat(binding: { nodeId?: string; accountHome?: string | null }, pid: number, identity?: string): Promise<string | undefined> | string | undefined {
    const own = this.ownHome(binding);
    if (own) return this.readThreadIdByPid(pid, identity, own);
    return identity === undefined ? this.readThreadIdByPid(pid) : this.readThreadIdByPid(pid, identity);
  }

  /** The thread-id resolver for one Codex home (undefined: the daemon's), kept so its process-home cache is reused. */
  private threadResolverFor(home: string | undefined): CodexThreadIdResolver {
    const selected = home ?? this.codexHome;
    let resolver = this.threadResolvers.get(selected ?? "");
    if (!resolver) {
      resolver = new CodexThreadIdResolver({ defaultHome: this.fs.homedir ?? os.homedir(), codexHome: selected,
        resolveHomeDirByPid: this.resolveHomeDirByPid });
      this.threadResolvers.set(selected ?? "", resolver);
    }
    return resolver;
  }

  /**
   * Bring the Codex config.toml to the state OpenRig-managed seats need: feature flag,
   * activity hooks and their trust, or the stripped block when hooks are disabled. Runs when
   * a daemon has Codex seats (boot) or is about to launch one, never for a daemon without
   * them: a rig with no Codex seat leaves the user's config alone. A failure warns and does
   * not block the launch.
   */
  async ensureManagedConfig(home?: string): Promise<{ hooksEnabled: boolean } | undefined> {
    return this.withConfigLock(() => { this.prepareHome(home); return this.applyManagedConfig(home); });
  }

  /** Make a seat's own Codex home ready (prepareSeatHome); why it couldn't be, also logged, or undefined. */
  private prepareHome(home: string | undefined): string | undefined {
    if (!home || !this.prepareSeatHome) return undefined;
    let note: string | undefined;
    try { note = this.prepareSeatHome(home); }
    catch (error) { note = `OpenRig couldn't prepare the Codex home ${home} (${(error as Error).message.split("\n")[0]})`; }
    if (note) console.error(`[openrig] runtime setup warning: ${note}`);
    return note;
  }

  /** Run `task` after every earlier config setup on this adapter has finished, whatever its outcome. */
  private withConfigLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.configLock.then(task, task);
    this.configLock = run.catch(() => undefined);
    return run;
  }

  /** Every write OpenRig makes to a Codex config file (config.toml, hooks.json) goes through here, so what it actually
   *  changed reaches the person's conversation (CodexConfigChanges). */
  private writeCodexConfig(path: string, content: string): void {
    const before = this.configChanges ? this.configText(path) : null;
    this.fs.writeFile(path, content);
    this.configChanges?.record(path, before, content);
  }

  /** A Codex config file's text for the record: empty when absent, null when it can't be read. */
  private configText(path: string): string | null {
    try { return this.fs.exists(path) ? this.fs.readFile(path) : ""; } catch { return null; }
  }

  private async applyManagedConfig(home?: string): Promise<{ hooksEnabled: boolean } | undefined> {
    if (!this.resolveManagedConfigSettings) return undefined;
    try {
      const { enabled, codexVersion } = await this.resolveManagedConfigSettings();
      this.ensureCodexFeatureFlag(enabled, { codexVersion }, home);
      if (enabled) this.ensureCodexActivityHooks(home);
      else this.removeCodexActivityHooks(home);
      return { hooksEnabled: enabled };
    } catch (err) {
      console.error(`[openrig] runtime setup warning: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Boot step, run after the plugin is vendored: install openrig-core into Codex only when hooks are enabled and some
   * Codex seat's resolved selection includes it. A daemon whose Codex seats didn't select it never installs it. An
   * upgrade waits while a Codex seat runs in the daemon's Codex home (#3385).
   */
  async ensureCodexCorePluginAtBoot(anySeatSelected: boolean, home?: string): Promise<void> {
    if (!anySeatSelected || !this.resolveHooksEnabled) return;
    const resolveHooksEnabled = this.resolveHooksEnabled;
    await this.withConfigLock(async () => {
      try {
        if (await resolveHooksEnabled()) {
          this.prepareHome(home);
          // Nothing prints the boot step's result, so its line for the person waits for their conversation, as a launch's does.
          const result = await this.ensureCodexCorePlugin(home);
          this.noteCorePluginStep(result, home, codexCorePluginNotice(result, this.resolveCodexConfigPath(home), false));
        }
      } catch (err) {
        console.error(`[openrig] runtime setup warning: ${(err as Error).message}`);
      }
    });
  }

  /** Hold one openrig-core step's line for the person's conversation. A wait is held per Codex home: a later step there
   *  that installs the plugin or finds it current withdraws it, so the person isn't told an upgrade waits once it has
   *  installed. File changes are recorded separately and stay. */
  private noteCorePluginStep(result: CodexCorePluginResult, home: string | undefined, notice: string | undefined): void {
    const waitKey = `openrig-core wait: ${nodePath.resolve(this.resolveCodexConfigPath(home))}`;
    if (result.outcome === "deferred") { this.configChanges?.note(result.reason, waitKey); return; }
    if (result.outcome === "installed" || result.outcome === "current" || result.upToDate) this.configChanges?.clearNote(waitKey);
    if (notice) this.configChanges?.note(notice);
  }

  /** Read only, whether the config registers and enables the plugin, independent of the cached version: the
   *  config layers allow the plugin, OpenRig's marketplace is recorded with this plugins folder as its source, and the user
   *  config enables the plugin. A missing, conflicting or unreadable registration doesn't count. */
  private corePluginRegistered(codexHome: string, pluginsDir: string): boolean {
    const layers: CodexConfigLayerRead[] = codexReadableConfigLayers(codexHome, this.codexSystemConfigDir).map((layer) => {
      if (!this.fs.exists(layer.path)) return { ...layer, state: "absent" as const };
      try { return { ...layer, state: "read" as const, content: this.fs.readFile(layer.path) }; }
      catch (error) { return { ...layer, state: "unreadable" as const, reason: (error as Error).message }; }
    });
    if (codexCorePluginEnablement(layers).decision !== "allow") return false;
    const user = layers.find((layer) => layer.name === "user config");
    const userConfig = user?.state === "read" ? user.content : null;
    const recorded = recordedMarketplaceSource(userConfig);
    if (typeof recorded !== "string") return false;
    const canonical = (p: string) => { try { return fs.realpathSync.native(nodePath.resolve(p)); } catch { return nodePath.resolve(p); } };
    return canonical(recorded) === canonical(pluginsDir) && userLayerEnablesCorePlugin(userConfig);
  }

  /**
   * #3385: a Codex start that resumes a conversation (an in-place restart, once its old Codex has stopped, or a restore)
   * completes an openrig-core upgrade waiting in its home, before its Codex starts, once no other Codex seat runs there.
   * It never makes a first install: the config must still register and enable the plugin; a cache folder alone isn't an
   * install. Returns why the upgrade still waits, for the start's own result; undefined otherwise.
   */
  async upgradeCorePluginForResume(nodeId: string | undefined, home?: string): Promise<string | undefined> {
    if (!this.resolveCorePluginSelected || !this.resolveHooksEnabled) return undefined;
    const resolveHooksEnabled = this.resolveHooksEnabled;
    return this.withConfigLock(async () => {
      try {
        if (!(await resolveHooksEnabled())) return undefined;
        this.prepareHome(home ?? this.homeFor({ nodeId }));
        const result = await this.ensureCodexCorePlugin(home, { exceptNodeId: nodeId, upgradeOnly: true });
        if (result.outcome === "deferred") return result.reason;
        // The upgrade a boot step or a launch told the person waits has installed, here or by a separate install: that line
        // gives way, and an install made here is named.
        const notice = result.outcome === "installed" ? codexCorePluginNotice(result, this.resolveCodexConfigPath(home), false) : undefined;
        this.noteCorePluginStep(result, home, notice);
        return undefined;
      } catch (err) {
        console.error(`[openrig] runtime setup warning: ${(err as Error).message}`);
        return undefined;
      }
    });
  }

  /**
   * Install the vendored openrig-core plugin into Codex through Codex's own commands, so a seat that selected it gets its
   * refocus and skills, trusting exact shipped hooks on first install and renewing proven owned content approvals. It runs only when the person's config
   * doesn't disable the plugin (codexCorePluginEnablement), and only when the installed version differs from the vendored
   * one. Codex owns its plugin cache; its immutable legacy trust baseline is never rewritten.
   *
   * #3385: replacing an installed version waits ("deferred") while a Codex seat other than `exceptNodeId` runs in that
   * home, or might: a running Codex points its hooks at the new folder but keeps the approvals it started with, so Codex
   * turns them off until it restarts. `upgradeOnly` does nothing unless the config still registers and enables the plugin
   * and such an upgrade is waiting.
   */
  async ensureCodexCorePlugin(home?: string, opts: { exceptNodeId?: string; upgradeOnly?: boolean } = {}): Promise<CodexCorePluginResult> {
    // P1: why a due relay mirror couldn't be written this pass, reported with the pass's own outcome.
    let mirrorNote: string | undefined;
    const report = (outcome: "installed" | "current" | "skipped" | "deferred", reason: string) => {
      const full = mirrorNote ? `${reason}; ${mirrorNote}` : reason;
      if (outcome !== "current" || mirrorNote) console.error(`[openrig] codex core plugin ${outcome}: ${full}`);
      return { outcome, reason: full };
    };
    // What this call actually wrote to the config's hook trust, for the person's notice (codexCorePluginNotice).
    let hooksTrusted = 0, trustRenewed = false;
    const pluginDir = this.resolveCorePluginDir?.();
    if (!pluginDir) return { outcome: "skipped", reason: "the openrig-core plugin isn't vendored" };
    let version: unknown;
    try { version = (JSON.parse(this.fs.readFile(nodePath.join(pluginDir, ".codex-plugin", "plugin.json"))) as { version?: unknown }).version; }
    catch { return report("skipped", "the vendored plugin has no readable Codex manifest"); }
    if (typeof version !== "string" || !/^[0-9A-Za-z._-]+$/.test(version)) return report("skipped", "the vendored plugin's Codex manifest has no usable version");
    const codexHome = nodePath.dirname(this.resolveCodexConfigPath(home));
    const cacheRoot = nodePath.join(codexHome, "plugins", "cache", CODEX_CORE_MARKETPLACE, CODEX_CORE_PLUGIN);
    const cachedDir = nodePath.join(cacheRoot, version);
    const cached = this.fs.exists(cachedDir);
    // The versions Codex's install would replace: the ones it keeps beside the vendored one's folder (null: unreadable).
    const replaced = cached ? [] : otherCoreVersions(cacheRoot, version);
    if (opts.upgradeOnly && (replaced?.length === 0 || !this.corePluginRegistered(codexHome, nodePath.dirname(pluginDir)))) {
      // P1: a restore still applies the person's activity-hook choice to the relays OpenRig owns.
      mirrorNote = this.reconcileActivityMirrorsInHome(codexHome, home);
      // The vendored version installed and registered here, by a separate install say: no upgrade waits here any more.
      const found = cached && this.corePluginRegistered(codexHome, nodePath.dirname(pluginDir)) ? { upToDate: true } : {};
      if (mirrorNote) return { ...report("skipped", "no openrig-core upgrade waits in this Codex home"), ...found };
      return { outcome: "skipped", reason: "no openrig-core upgrade waits in this Codex home", ...found };
    }

    const shipped = nodePath.resolve(import.meta.dirname, "../../assets/plugins/openrig-core");
    const ownFiles: string[] = [];
    const collect = (dir: string, relative = "hooks") => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const child = nodePath.join(relative, entry.name);
        if (entry.isDirectory()) collect(nodePath.join(dir, entry.name), child);
        else ownFiles.push(child);
      }
    };
    collect(nodePath.join(shipped, "hooks"));
    ownFiles.push(".codex-plugin/plugin.json");
    const matchesShipped = (dir: string) => ownFiles.every(relative => {
      try {
        const source = fs.readFileSync(nodePath.join(shipped, relative));
        const expected = process.platform === "win32" && ["hooks/claude.json", "hooks/codex.json"].includes(relative.replaceAll("\\", "/"))
          ? Buffer.from(platformPluginFile("openrig-core", relative, source.toString("utf8"))) : source;
        return fs.readFileSync(nodePath.join(dir, relative)).equals(expected);
      }
      catch { return false; }
    });
    if (!matchesShipped(pluginDir)) return report("skipped", "vendored hook files differ from this daemon's shipped plugin; existing choices are left alone");
    // Installation retains the hook-file predicate; any approval requires the complete shipped tree, or that tree without the
    // skills this machine leaves out (skills.core_leave_out), as the vendor service copied it.
    let leaveOut: ReadonlySet<string> = new Set();
    try { leaveOut = new Set(this.resolveCoreLeaveOut?.() ?? []); } catch { /* no setting read: the complete tree only */ }
    const matchesShippedTree = (dir: string) => {
      try {
        const installed = codexPluginContentHash(dir, true);
        return installed === shippedCodexPluginContentHash(shipped, true)
          || (leaveOut.size > 0 && installed === shippedCodexPluginContentHash(shipped, true, leaveOut));
      } catch { return false; }
    };
    // The approved content: the shipped bytes, less the left-out skills when the installed copy is without them.
    const shippedHashFor = (dir: string) => codexPluginContentHash(shipped, false,
      codexPluginContentHash(dir, true) === codexPluginContentHash(shipped, true) ? new Set<string>() : leaveOut);

    const readLayers = (): CodexConfigLayerRead[] => codexReadableConfigLayers(codexHome, this.codexSystemConfigDir).map((layer) => {
      if (!this.fs.exists(layer.path)) return { ...layer, state: "absent" as const };
      try { return { ...layer, state: "read" as const, content: this.fs.readFile(layer.path) }; }
      catch (error) { return { ...layer, state: "unreadable" as const, reason: (error as Error).message }; }
    });
    const layers = readLayers();
    const enablement = codexCorePluginEnablement(layers);
    if (enablement.decision !== "allow") return report("skipped", enablement.reason);
    // P1: the person's activity-hook choice reaches the relays OpenRig owns on every pass.
    mirrorNote = this.reconcileActivityMirrors(this.resolveCodexConfigPath(home), readLayers);

    const pluginsDir = nodePath.dirname(pluginDir);
    const userLayer = layers.find((layer) => layer.name === "user config");
    const userConfig = userLayer?.state === "read" ? userLayer.content : null;
    const recorded = recordedMarketplaceSource(userConfig);
    // Compared as real paths, so a marketplace recorded through a symlink to the plugins folder is the same source.
    const canonical = (p: string) => { try { return fs.realpathSync.native(nodePath.resolve(p)); } catch { return nodePath.resolve(p); } };
    if (recorded !== undefined && (recorded === null || canonical(recorded) !== canonical(pluginsDir))) {
      return report("skipped", `a marketplace named ${CODEX_CORE_MARKETPLACE} is already configured with another source; it's left alone`);
    }

    // Current only when Codex would load it: the vendored version is in its store AND the user config still registers it
    // (our marketplace, and an explicit enabled = true, which Codex's install writes). Codex loads only configured
    // plugins, so a cache left behind after the entry or the marketplace was removed is installed again.
    // Codex's "continue without trusting" choice writes no state, so an existing install with no hooks.state entry for any
    // of OpenRig's hooks may be an unrecorded skip, or an older install that never granted them. OpenRig trusts its own
    // exact shipped hooks there as on a first install (#17). Any recorded choice for one of them, or a layer it can't read,
    // leaves native review in place. A proven owned grant may renew its content approval, and its declarations when a new
    // shipped bundle changes them and every approval still matches OpenRig's own record.
    const firstInstall = !this.fs.exists(cacheRoot) && !layers.some(layer => layer.state === "read"
      && Object.hasOwn((parseToml(layer.content).plugins ?? {}) as object, CODEX_CORE_PLUGIN_KEY));
    const noOwnHookChoice = (read: CodexConfigLayerRead[]) => {
      try { return read.every(layer => layer.state === "absent" || (layer.state === "read" && !holdsOwnHookChoice(parseToml(layer.content)))); }
      catch { return false; }
    };
    const renewContentApproval = (freshGrant = false) => {
      const configPath = this.resolveCodexConfigPath(home);
      const currentLayers = readLayers();
      if (codexCorePluginEnablement(currentLayers).decision !== "allow") return;
      const before = this.fs.readFile(configPath);
      const currentSource = recordedMarketplaceSource(before);
      if (currentSource == null || canonical(currentSource) !== canonical(pluginsDir) || !userLayerEnablesCorePlugin(before)) return;
      let content = before;
      const mirrors = freshGrant ? grantedMirrors : readOwnedCodexApproval(configPath)?.mirrors ?? {};
      const planned = planOwnedCodexContentApproval({ configPath, content, layers: currentLayers, shipped, installed: cachedDir, freshGrant, mirrors, leaveOut });
      if (!planned) return;
      for (const [key, hash] of Object.entries(planned.trustedHashes)) content = upsertCodexHookTrust(content, key, hash);
      // The declaration writer ends the file with one newline; keep the owner's own ending.
      if (content !== before) content = content.replace(/\n*$/, /\n*$/.exec(before)?.[0] ?? "");
      for (const [key, hash] of Object.entries(planned.hashes)) content = upsertCodexHookTrust(content, key, hash, "trusted_content_hash");
      // The line writer must not alter examples in strings or duplicate quoted keys.
      try {
        const expected = parseToml(before) as { hooks: { state: Record<string, Record<string, unknown>> } };
        for (const [key, hash] of Object.entries(planned.trustedHashes)) expected.hooks.state[key]!.trusted_hash = hash;
        for (const [key, hash] of Object.entries(planned.hashes)) expected.hooks.state[key]!.trusted_content_hash = hash;
        if (!isDeepStrictEqual(parseToml(content), expected)) return;
      } catch { return; } // Leave native review and owner bytes intact for unsupported TOML spellings.
      // A concurrent native choice wins: in this file, or in any layer the plan read (a layer appearing, changing,
      // disappearing or becoming unreadable counts).
      if (this.fs.readFile(configPath) !== before || !isDeepStrictEqual(readLayers(), currentLayers)) return;
      this.writeCodexConfigWithOwnedApproval(configPath, before, content, planned.approval);
      if (content !== before) trustRenewed = true;
    };
    // First install grants declarations; Codex0.164 also requires full-bundle content approval. Existing declaration
    // choices are never rewritten. No cache files or native baseline files are rewritten here.
    const grantedMirrors: Record<string, string> = {};
    const grantOwnHooks = (): number => {
      const grantLayers = readLayers();
      if (codexCorePluginEnablement(grantLayers).decision !== "allow" || !matchesShippedTree(cachedDir)) return 0;
      // An existing install is granted only while no layer records a choice for any of these hooks, decided on this read.
      if (!firstInstall && !noOwnHookChoice(grantLayers)) return 0;
      let freshGrants = 0;
      const configPath = this.resolveCodexConfigPath(home);
      const before = this.fs.readFile(configPath);
      let content = before;
      // The projected manifest is the one Codex loads on Windows, so its declarations are the ones granted.
      const hookManifest = JSON.parse(platformPluginFile("openrig-core", "hooks/codex.json", fs.readFileSync(nodePath.join(shipped, "hooks/codex.json"), "utf8")));
      // P1: an event whose OpenRig activity hook the person turned off gets its plugin relay trusted and off.
      const off = this.openRigActivityEventsOff(configPath) ?? new Set<string>();
      const mirrors: Record<string, string> = {};
      const declarations: Record<string, string> = {};
      try {
        for (const [event, groups] of Object.entries(hookManifest.hooks) as Array<[string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout: number }> }>]> ) {
          groups.forEach((group, groupIndex) => group.hooks.forEach((handler, handlerIndex) => {
            const { key, hash } = codexHookTrust.computeCodexHookTrust(event, {
              ...handler, timeoutSec: handler.timeout, matcher: group.matcher,
              keySource: `${CODEX_CORE_PLUGIN_KEY}:hooks/codex.json`, groupIndex, handlerIndex,
            });
            // Any existing choice in any readable layer/profile wins; never overwrite enabled=false or an old hash.
            const hasChoice = (doc: unknown): boolean => {
              if (!doc || typeof doc !== "object") return false;
              const value = doc as { hooks?: { state?: Record<string, unknown> } };
              return Object.hasOwn(value.hooks?.state ?? {}, key) || Object.values(doc).some(hasChoice);
            };
            if (!hasChoice(parseToml(content)) && !grantLayers.some(layer => layer.state === "read" && hasChoice(parseToml(layer.content)))) {
              content = upsertCodexHookTrust(content, key, hash);
              if (off.has(event) && handler.command.includes("hooks/scripts/activity-relay.cjs")) {
                content = upsertCodexHookDisabled(content, key);
                mirrors[key] = event;
              }
              declarations[key] = hash;
              freshGrants++;
            }
          }));
        }
      } catch { return 0; } // A config the line writer can't extend (an inline hooks table, say) gets no grant; review stays.
      if (freshGrants === 0 || this.fs.readFile(configPath) !== before) return 0; // A concurrent native choice wins.
      if (Object.keys(mirrors).length > 0) {
        const previous = readOwnedCodexApproval(configPath);
        this.writeCodexConfigWithOwnedApproval(configPath, before, content, {
          schema: 1, plugin: CODEX_CORE_PLUGIN_KEY,
          contentHash: previous?.contentHash ?? shippedHashFor(cachedDir),
          declarations: { ...previous?.declarations, ...declarations },
          mirrors: { ...previous?.mirrors, ...mirrors },
        });
      } else {
        this.writeCodexConfig(configPath, content);
      }
      Object.assign(grantedMirrors, mirrors);
      return freshGrants;
    };
    // Grants run only when eligible, in the same order as before; the count is what was written.
    const grant = (eligible: boolean): boolean => {
      if (!eligible) return false;
      hooksTrusted = grantOwnHooks();
      return hooksTrusted === 6;
    };
    if (cached && recorded !== undefined && userLayerEnablesCorePlugin(userConfig)) {
      renewContentApproval(grant(noOwnHookChoice(layers)));
      return { ...report("current", `${CODEX_CORE_PLUGIN_KEY} ${version} is installed and registered`), hooksTrusted, trustRenewed };
    }
    if (replaced === null || replaced.length > 0) {
      const holding = await this.codexSeatsRunningIn(codexHome, opts.exceptNodeId);
      if (holding.running.length > 0 || holding.unknown.length > 0 || holding.unlisted) {
        return report("deferred", corePluginWait({ home: codexHome, version, installed: replaced, ...holding }));
      }
    }
    const manifestPath = nodePath.join(pluginsDir, CODEX_MARKETPLACE_MANIFEST_PATH);
    const manifest = codexCoreMarketplaceManifest();
    if (!this.fs.exists(manifestPath) || this.fs.readFile(manifestPath) !== manifest) {
      this.fs.mkdirp(nodePath.dirname(manifestPath));
      this.fs.writeFile(manifestPath, manifest);
    }
    const env: NodeJS.ProcessEnv = codexPluginChildEnv(process.env, { codexHome, launchPath: this.launchPath });
    // Codex's own install writes the config too. Only what it wrote under OpenRig's marketplace and plugin is OpenRig's change:
    // another Codex session using this home may write the file meanwhile.
    const installConfig = this.resolveCodexConfigPath(home);
    const beforeInstall = this.configChanges ? this.configText(installConfig) : null;
    const recordInstall = () => this.configChanges?.record(installConfig, beforeInstall, this.configText(installConfig), ownsCoreInstallKey);
    if (recorded === undefined) {
      const added = await this.runCodexCli(["plugin", "marketplace", "add", pluginsDir], env);
      if (added.status !== 0) recordInstall();
      if (added.status !== 0) return report("skipped", `codex plugin marketplace add failed: ${(added.stderr || added.stdout).trim() || `exit ${added.status}`}`);
    }
    const installed = await this.runCodexCli(["plugin", "add", CODEX_CORE_PLUGIN_KEY], env);
    recordInstall();
    if (installed.status !== 0) return report("skipped", `codex plugin add failed: ${(installed.stderr || installed.stdout).trim() || `exit ${installed.status}`}`);
    renewContentApproval(grant(firstInstall || noOwnHookChoice(layers)));
    return { ...report("installed", `${CODEX_CORE_PLUGIN_KEY} ${version} through Codex's own install (${enablement.reason})`), hooksTrusted, trustRenewed };
  }

  /**
   * #3385: the Codex seats that run in `codexHome`, other than `exceptNodeId`. A seat counts when its home (its own
   * CODEX_HOME, else HOME/.codex, from the process itself) is this one and the pane of its bound tmux session runs a Codex process. Codex loads the
   * installed plugin into every session in a home, so seats that didn't select openrig-core count too. A seat whose session,
   * pane or processes can't be read is `unknown`, never not running; an unbound seat, or a session tmux says is gone, isn't
   * running.
   */
  private async codexSeatsRunningIn(codexHome: string, exceptNodeId: string | undefined): Promise<{ running: string[]; unknown: string[]; unlisted?: true }> {
    const running: string[] = [];
    const unknown: string[] = [];
    if (!this.listCodexSeats) return { running, unknown };
    let seats: CodexSeatRecord[];
    try { seats = await this.listCodexSeats(); }
    catch { return { running, unknown, unlisted: true }; }
    const target = realPathOf(codexHome);
    let rows: Promise<CodexProcess[]> | undefined;
    const table = () => (rows ??= Promise.resolve().then(() => this.listProcessesShared()));
    const live: Array<{ session: string; pids: number[] }> = [];
    for (const seat of seats) {
      if (seat.nodeId === exceptNodeId || !seat.tmuxSession) continue;
      const pids = await this.sessionCodexPids(seat.tmuxSession, table);
      if (pids === "unknown") unknown.push(seat.tmuxSession);
      else if (pids.length > 0) live.push({ session: seat.tmuxSession, pids });
    }
    // Batch the OS capture: a macOS daemon must not start one osascript process per seat.
    let homes: ReadonlyMap<number, string>;
    try { homes = await this.readCodexHomes([...new Set(live.flatMap(seat => seat.pids))]); }
    catch { homes = new Map(); }
    for (const seat of live) {
      const values = seat.pids.map(pid => homes.get(pid));
      if (values.some(home => home && nodePath.isAbsolute(home) && realPathOf(home) === target)) running.push(seat.session);
      else if (values.some(home => !home || !nodePath.isAbsolute(home))) unknown.push(`${seat.session} (Codex home unreadable)`);
    }
    return { running, unknown };
  }

  /** Whether a tmux session's pane runs a Codex process: the pane's own process or one below it. */
  private async sessionCodexPids(session: string, table: () => Promise<CodexProcess[]>): Promise<number[] | "unknown"> {
    try {
      const probe = await this.tmux.probeSession(session);
      if (probe.state === "absent" || isMissingTmuxServer(probe)) return [];
      if (probe.state !== "present") return "unknown";
      const panePid = await this.tmux.getPanePid(session);
      if (!panePid) return "unknown";
      const rows = await table();
      // A pane tmux keeps after its process exited (remain-on-exit, as the pane cutover leaves it) still reports that pid.
      // tmux says when the pane is dead: then its seat runs no Codex. A live pid the table missed stays unknown.
      if (!rows.some((row) => row.pid === panePid)) return (await this.tmux.isPaneDead(session)) ? [] : "unknown";
      return paneCodexProcesses(rows, panePid).map(row => row.pid);
    } catch {
      return "unknown";
    }
  }

  /**
   * Boot step for a daemon without Codex seats: when runtime.codex.hooks_enabled is false,
   * strip OpenRig's managed hooks block, as every boot did before. Removal writes only when
   * the block is present, so a config without it stays byte-identical, and with hooks enabled
   * nothing is touched. Without this an operator with no Codex seat has no OpenRig way to
   * remove a stale block. A failure warns.
   */
  async stripManagedHooksIfDisabled(): Promise<void> {
    if (!this.resolveHooksEnabled) return;
    try {
      if (!(await this.resolveHooksEnabled())) this.removeCodexActivityHooks();
    } catch (err) {
      console.error(`[openrig] runtime setup warning: ${(err as Error).message}`);
    }
  }

  /**
   * plugin-primitive Phase 3a slice 3.5 — ensure Codex feature flag.
   *
   * When `enabled` is true, idempotently writes `codex_hooks = true` under
   * `[features]` in `~/.codex/config.toml`, creating the file if missing.
   * When `enabled` is false, makes ZERO modifications — the operator is
   * managing Codex config independently and the daemon does not touch it.
   *
   * Replaces the activity-hook-injection-coupled feature-flag set call
   * that lived inside the auto-injected activity-hook provisioning path
   * pre-rip (plugin-primitive Phase 3a slice 3.1).
   */
  ensureCodexFeatureFlag(enabled: boolean, opts?: { codexVersion?: string }, home?: string): void {
    if (!enabled) return;
    if (!opts?.codexVersion) return;
    if (isCodex013xOrLater(opts.codexVersion)) return;
    const configPath = this.resolveCodexConfigPath(home);
    const existing = this.fs.exists(configPath) ? this.fs.readFile(configPath) : "";
    const updated = upsertCodexHooksFeature(existing);
    if (updated !== existing) {
      this.fs.mkdirp(nodePath.dirname(configPath));
      this.writeCodexConfig(configPath, updated);
    }
  }

  /**
   * OPR.0.4.1.10 FR-A — write the OpenRig activity hooks into Codex's config layer
   * (`~/.codex/config.toml` inline `[hooks]`) so an OpenRig-launched Codex seat is
   * hook-PRIMARY from clean shipped config. Idempotent managed-block upsert for the
   * four events SessionStart / UserPromptSubmit / Stop / PermissionRequest; each
   * command is `node "<activityRelayPath>"` (the daemon's OWN shipped relay, FR-B —
   * cwd-independent, version-matched, NOT `${PLUGIN_ROOT}` nor a per-cwd copy). Also
   * pins `[features].hooks = true` (canonical key; the deprecated `codex_hooks` alias
   * is intentionally NOT used here). Trust is scoped to the exact authored hook
   * hashes below; remaining native review prompts require an operator decision.
   * The relay inherits the seat's OPENRIG_* env from the tmux session.
   *
   * Fail-safe: skips + warns when the relay asset is missing — never writes a hook that
   * points at a nonexistent script. Verified-firsthand (Codex 0.139, a recorded proof):
   * on the OpenRig-managed launch path — managed inline hooks + trusted + the relay env
   * delivered into the seat (OPENRIG_URL + OPENRIG_ACTIVITY_HOOK_TOKEN + session/node/runtime)
   * — all four events, SessionStart included, deliver as runtime_hook activity. Without the
   * relay env the hooks are still trusted/visible but no activity rows land. (A bare/manual
   * codex TUI launch lacks that context and may not deliver SessionStart — not how OpenRig
   * launches seats.)
   */
  ensureCodexActivityHooks(home?: string): void {
    const relay = this.activityRelayPath;
    if (!relay || !this.fs.exists(relay)) {
      if (relay) {
        console.error(`[openrig] codex activity hooks skipped: relay asset not found at ${relay}`);
      }
      return;
    }
    const configPath = this.resolveCodexConfigPath(home);
    let existing = this.fs.exists(configPath) ? this.fs.readFile(configPath) : "";
    const hooksPath = nodePath.join(nodePath.dirname(configPath), "hooks.json");
    let rollbackMove: (() => void) | undefined;
    let recordMoveWrite: ((file: string, content: string | undefined) => void) | undefined;
    if (this.fs.exists(hooksPath)) {
      let inline: { hooks?: unknown };
      let unmarkedInline: { hooks?: unknown };
      let document: ReturnType<typeof parseCodexHooksJson>;
      try {
        inline = parseToml(existing);
        unmarkedInline = parseToml(stripCodexActivityHooks(existing, `node "${relay}"`));
        document = parseCodexHooksJson(this.fs.readFile(hooksPath));
      } catch (err) {
        console.error(`[openrig] codex activity hooks skipped for ${nodePath.dirname(configPath)}: ${(err as Error).message}; left untouched`);
        return;
      }
      // Only the person's handlers select the source. OpenRig's old group may be in the other file.
      // When both hold the person's hooks, Codex loads both; keep our existing JSON preference without moving theirs.
      // Removal cannot empty unmarked inline groups. Complete those in place instead of starting a move that stops halfway.
      const keepInline = OPENRIG_ACTIVITY_HOOK_EVENTS.some(event => openRigInlineGroupIndex(unmarkedInline, event, `node "${relay}"`) >= 0);
      // A seat's declared tool hooks are OpenRig's to write, so they don't choose the source either.
      const personInline = withoutDeclaredToolHooks(inline.hooks, readToolHookRecordOrEmpty(configPath));
      const useJson = !keepInline && (!hasCodexHookHandlers(personInline, "inline") || hasCodexHookHandlers(document.hooks, "json"));
      const moving = OPENRIG_ACTIVITY_HOOK_EVENTS.some(event => useJson
        ? openRigInlineGroupIndex(inline, event) >= 0
        : document.hooks[event]?.some(isOpenRigActivityGroup));
      if (moving) {
        // A move must not discard working hooks before the complete destination (including trust) parses.
        try {
          if (useJson) {
            if (!this.ensureCodexJsonActivityHooks(existing, configPath, hooksPath, relay, true)) return;
          } else {
            const disabled = this.openRigActivityEventsOff(configPath);
            if (!disabled) throw new Error("the existing activity-hook choices could not be read; the source is kept");
            this.prepareCodexInlineActivityHooks(existing, configPath, relay, disabled, true);
          }
        } catch (err) {
          console.error(`[openrig] codex activity hooks kept in their previous source: ${(err as Error).message}`);
          return;
        }
        // Reuse removal's capture and positional-state move (#4269), only for the source we leave.
        // The destination's explicit choice stays there and wins over a carried disable.
        try {
          // A move touches two native files and the captured choices. Restore only bytes we observed or wrote.
          const parkedPath = nodePath.join(nodePath.dirname(configPath), ".openrig-activity-hook-disables.json");
          const before = new Map<string, string | undefined>([
            [configPath, existing], [hooksPath, this.fs.readFile(hooksPath)], [parkedPath, readOwnedCodexRecord(parkedPath)],
          ]);
          const known = new Map([...before].map(([file, content]) => [file, new Set([content])]));
          recordMoveWrite = (file, content) => { known.get(file)?.add(content); };
          rollbackMove = () => {
            const order = useJson ? [hooksPath, configPath, parkedPath] : [configPath, hooksPath, parkedPath];
            for (const file of order) {
              try {
                const current = file === parkedPath ? readOwnedCodexRecord(file) : this.fs.exists(file) ? this.fs.readFile(file) : undefined;
                const original = before.get(file);
                if (current === original) continue;
                if (!known.get(file)?.has(current)) {
                  console.error(`[openrig] codex hook move rollback kept ${file}: it changed outside the move`);
                  continue;
                }
                if (file === parkedPath) writeOwnedCodexRecord(file, original);
                else if (original !== undefined) this.writeCodexConfig(file, original);
              } catch (error) {
                console.error(`[openrig] codex hook move rollback could not restore ${file}: ${(error as Error).message}`);
              }
            }
          };
          this.removeCodexActivityHooksFromSource(home, useJson ? "inline" : "json", recordMoveWrite);
          existing = this.fs.readFile(configPath);
          const remaining = useJson ? parseToml(existing) : parseCodexHooksJson(this.fs.readFile(hooksPath));
          if (OPENRIG_ACTIVITY_HOOK_EVENTS.some(event => useJson
            ? openRigInlineGroupIndex(remaining, event) >= 0
            : (remaining as ReturnType<typeof parseCodexHooksJson>).hooks[event]?.some(isOpenRigActivityGroup))) {
            rollbackMove?.();
            console.error(`[openrig] codex activity hooks kept in their previous source: the move could not preserve their choices`);
            return;
          }
        } catch (err) {
          rollbackMove?.();
          console.error(`[openrig] codex activity-hook source move could not be confirmed: ${(err as Error).message}`);
          return;
        }
      }
      if (useJson) {
        try {
          if (!this.ensureCodexJsonActivityHooks(existing, configPath, hooksPath, relay, false, recordMoveWrite)) rollbackMove?.();
        } catch (error) { rollbackMove?.(); throw error; }
        return;
      }
    }
    const remainingDisables = this.readParkedActivityHookDisables(configPath);
    let config: string;
    try { config = this.prepareCodexInlineActivityHooks(existing, configPath, relay, remainingDisables, recordMoveWrite !== undefined); }
    catch (err) {
      rollbackMove?.();
      console.error(`[openrig] codex activity hooks skipped: ${configPath}: ${(err as Error).message}; left untouched`);
      return;
    }
    try {
      if (config !== existing) {
        this.fs.mkdirp(nodePath.dirname(configPath));
        recordMoveWrite?.(configPath, config);
        this.writeCodexConfig(configPath, config);
      }
      this.writeParkedActivityHookDisables(configPath, remainingDisables, recordMoveWrite);
    } catch (error) { rollbackMove?.(); throw error; }
  }

  /**
   * #5208: write the tool hooks this seat's projection declared into its Codex home's config.toml, and take out the ones it
   * no longer declares. Trust stays Codex's: nothing here writes `trusted_hash` or turns a hook on, and the result must
   * equal the file plus exactly the planned groups, or nothing is written. Returns what to tell the person.
   */
  private applyDeclaredToolHooks(binding: NodeBinding, home: string | undefined, mode: "fresh" | "resume" | "fork"): string[] {
    const seat = binding.nodeId ?? binding.tmuxSession;
    const declaration = seat ? this.declaredToolHooks.get(seat) : undefined;
    if (!seat || !declaration) return [];
    this.declaredToolHooks.delete(seat);
    if (mode === "resume") return [];
    const configPath = this.resolveCodexConfigPath(home);
    const warnings = declaration.problems.map((problem) => `Codex tool hooks not written: ${problem}`);
    let outcome = "left untouched";
    try {
      const recordPath = codexToolHookRecordPath(configPath);
      const saved = readOwnedCodexRecord(recordPath);
      if (saved === undefined && declaration.hooks.length === 0) return warnings;
      const record = parseCodexToolHookRecord(saved);
      const existing = this.fs.exists(configPath) ? this.fs.readFile(configPath) : "";
      const document = parseToml(existing) as { hooks?: Record<string, unknown> };
      const state = codexHookStateOf(document), sources = codexHookSourcePaths(configPath);
      const plan = planCodexToolHooks({
        groupsOf: (event) => {
          const groups = document.hooks?.[event];
          if (groups !== undefined && !Array.isArray(groups)) throw new Error(`hooks.${event} isn't a list of hook groups`);
          return groups ?? [];
        },
        turnedOff: (event, group) => sources.some((source) => state[`${source}:${CODEX_TOOL_HOOK_LABEL[event]}:${group}:0`]?.enabled === false),
        record, seat, declared: declaration.hooks, partial: declaration.problems.length > 0,
      });
      const config = plan.events.length > 0 ? writeToolHookGroups(existing, document, configPath, plan.events) : existing;
      if (config !== existing) this.fs.mkdirp(nodePath.dirname(configPath));
      const next = `${JSON.stringify(plan.record, null, 2)}\n`;
      const recorded = next !== saved && (saved !== undefined || plan.record.hooks.length > 0);
      if (config !== existing) {
        assertNoProfileChoicesMove(configPath, sources, plan.events);
        // The record names the old hooks and the new ones while config.toml changes: an unrecorded one left by a stop in
        // between would read as the person's for good.
        const before = record.hooks.filter((hook) => !plan.record.hooks.some((kept) => isDeepStrictEqual([kept.event, kept.group], [hook.event, hook.group])));
        writeOwnedCodexRecord(recordPath, `${JSON.stringify({ ...plan.record, hooks: [...plan.record.hooks, ...before] }, null, 2)}\n`);
        try { this.writeCodexConfig(configPath, config); }
        catch (err) {
          // A write that fails partway can leave the file cut short: put its text back before the record. What isn't the
          // start of this write came from someone else in between, and stays; so does the record, as it may hold the new hooks.
          // Compared as bytes: a write can stop inside a character, which then reads back as another one.
          const left = this.configText(configPath);
          // Said before the read below, which can fail too.
          if (left !== existing) outcome = "it may be incomplete, so check it before the next Codex launch";
          const bytes = left ? this.fs.readBytes?.(configPath) ?? Buffer.from(left) : Buffer.alloc(0);
          if (left !== existing && !Buffer.from(config).subarray(0, bytes.length).equals(bytes)) {
            outcome = "something else changed it meanwhile, and that was kept";
            throw err;
          }
          if (left !== existing) {
            this.writeCodexConfig(configPath, existing);
            outcome = "its previous text was put back";
          }
          writeOwnedCodexRecord(recordPath, saved);
          throw err;
        }
      }
      if (recorded) {
        try { writeOwnedCodexRecord(recordPath, next); }
        catch (err) {
          if (config === existing) throw err;
          warnings.push(`OpenRig's record of the Codex tool hooks in ${configPath} wasn't updated: ${(err as Error).message}`);
        }
      }
      if (config !== existing) {
        warnings.push(`Codex tool hooks changed in ${configPath} for this seat's declaration. Codex skips a new or edited hook until a person trusts it in Codex (/hooks), and every Codex session using that home reads them.${
          plan.events.some(({ groups }) => groups.some((entry) => entry.off)) ? " A new one that may replace a hook a person turned off starts turned off." : ""}`);
      }
    } catch (err) {
      warnings.push(`Codex tool hooks not written to ${configPath}: ${(err as Error).message}; ${outcome}`);
    }
    return warnings;
  }

  /** Build and validate the whole inline destination before either source is changed. */
  private prepareCodexInlineActivityHooks(existing: string, configPath: string, relay: string, remainingDisables: Set<string>, requireTrust = false): string {
    const withHooks = upsertCodexActivityHooks(existing, relay);
    if (!changesOnlyOpenRigActivityHooks(existing, withHooks, `node "${relay}"`)) {
      throw new Error("writing OpenRig's hooks would change other settings or produce unreadable TOML");
    }
    const document = parseToml(withHooks);
    if (OPENRIG_ACTIVITY_HOOK_EVENTS.some(event => openRigInlineGroupIndex(document, event, `node "${relay}"`) < 0)) {
      throw new Error("the inline destination does not contain all four OpenRig activity hooks");
    }
    return this.applyCodexActivityHookTrust(withHooks, configPath, relay, remainingDisables, requireTrust);
  }

  /**
   * OpenRig's activity hooks in an existing hooks.json: one marked group per event (statusMessage "OpenRig activity"),
   * replaced where it already is or appended after the user's groups, so their positions (and the trust Codex keys by
   * position) don't move. OpenRig's own inline block from an earlier launch moves out of config.toml; the user's hooks,
   * in either file, stay where they are. Trust is written for exactly our groups, keyed by the hooks.json path. A file
   * OpenRig can't read as hooks is left untouched, with a warning.
   */
  private ensureCodexJsonActivityHooks(existing: string, configPath: string, hooksPath: string, relay: string, validateOnly = false, onWrite?: (file: string, content: string | undefined) => void): boolean {
    const original = this.fs.readFile(hooksPath);
    let document: { hooks: Record<string, unknown[]> };
    try { document = parseCodexHooksJson(original); }
    catch (err) {
      console.error(`[openrig] codex activity hooks skipped: ${hooksPath} can't be read as hooks (${(err as Error).message}); left untouched`);
      return false;
    }
    const command = `node "${relay}"`;
    const keySources = [codexHookTrustSource(hooksPath)];
    const parked = this.readParkedActivityHookDisables(configPath);
    const stripped = upsertCodexFeaturesHooksEnabled(stripCodexActivityHooks(existing, command));
    let before: unknown = null;
    let expected: { hooks?: { state?: CodexHookState } } | null = null;
    try { before = parseToml(existing); expected = parseToml(stripped) as { hooks?: { state?: CodexHookState } }; }
    catch (err) {
      console.error(`[openrig] codex activity hooks skipped: ${configPath} can't be read as TOML (${(err as Error).message}); left untouched`);
      return false;
    }
    if (!expected) return false;
    const inlineSources = codexHookSourcePaths(configPath);
    const beforeState = codexHookStateOf(before);
    let config = stripped;
    for (const event of OPENRIG_ACTIVITY_HOOK_EVENTS) {
      const groups = document.hooks[event] ?? [];
      const found = groups.findIndex(isOpenRigActivityGroup);
      const groupIndex = found < 0 ? groups.length : found;
      groups[groupIndex] = openRigActivityGroup(command);
      document.hooks[event] = groups;
      const label = CODEX_HOOK_EVENT_KEY_LABEL[event];
      const inlineIndex = openRigInlineGroupIndex(before, event);
      const disabled = parked.has(event) || openRigActivityOff(beforeState, label, codexHookSourcePaths(hooksPath), groupIndex)
        || openRigActivityOff(beforeState, label, inlineSources, inlineIndex);
      const state = ((expected.hooks ??= {}).state ??= {});
      for (const keySource of keySources) {
        const { key, hash } = computeCodexHookTrust(event, { keySource, command, timeoutSec: 5, groupIndex, statusMessage: OPENRIG_ACTIVITY_STATUS });
        config = upsertCodexHookTrust(config, key, hash);
        // A disable found under any spelling fills an absent choice at the one key, and never replaces an explicit one.
        const carryDisable = disabled && state[key]?.enabled === undefined;
        if (carryDisable) config = upsertCodexHookDisabled(config, key);
        state[key] = { ...state[key], trusted_hash: hash, ...(carryDisable ? { enabled: false } : {}) };
      }
    }
    // The line writers must give exactly the planned fields in valid TOML (they don't read every TOML spelling);
    // otherwise neither file changes, and OpenRig's old inline block, if any, stays working.
    try {
      if (!sameToml(parseToml(config), expected)) throw new Error("its trust records couldn't be written exactly");
    } catch (err) {
      console.error(`[openrig] codex activity hooks skipped: ${configPath}: ${(err as Error).message}; left untouched`);
      return false;
    }
    if (validateOnly) return true;
    const json = `${JSON.stringify(document, null, 2)}\n`;
    if (json !== original) { onWrite?.(hooksPath, json); this.writeCodexConfig(hooksPath, json); }
    if (config !== existing) {
      this.fs.mkdirp(nodePath.dirname(configPath));
      onWrite?.(configPath, config);
      this.writeCodexConfig(configPath, config);
    }
    this.writeParkedActivityHookDisables(configPath, new Set(), onWrite);
    return true;
  }

  /**
   * OPR.0.4.3.33 — compute + splice Codex's `[hooks.state."<key>"] trusted_hash` for our 4
   * authored activity hooks into `content`, keyed by the config file's resolved path (see
   * codexHookTrustSource); an off choice recorded under any spelling (codexHookSourcePaths) is carried there. The command
   * string is the value Codex deserializes from our TOML literal `'node "<relay>"'` — i.e.
   * `node "<relay>"` WITHOUT the outer TOML quote delimiters. Retained inline handlers
   * may have a status message even when Codex has moved them outside the managed block.
   */
  private applyCodexActivityHookTrust(content: string, configPath: string, relay: string, remainingDisables: Set<string>, requireTrust = false): string {
    const keySources = [codexHookTrustSource(configPath)];
    const state = codexHookStateOf(parseToml(content));
    const command = `node "${relay}"`;
    // Both retained unmarked groups and newly filled events are keyed at their actual native positions.
    const full = parseToml(content) as {
      hooks?: Partial<Record<(typeof OPENRIG_ACTIVITY_HOOK_EVENTS)[number], Array<{ hooks?: Array<{ statusMessage?: string }> }>>>;
    };
    let next = content;
    for (const event of OPENRIG_ACTIVITY_HOOK_EVENTS) {
      const groupIndex = openRigInlineGroupIndex(full, event, command);
      if (groupIndex < 0) continue;
      const label = CODEX_HOOK_EVENT_KEY_LABEL[event];
      const disabled = remainingDisables.has(event) || openRigActivityOff(state, label, codexHookSourcePaths(configPath), groupIndex);
      const statusMessage = full.hooks?.[event]?.[groupIndex]?.hooks?.[0]?.statusMessage;
      let applied = true;
      for (const keySource of keySources) {
        const { key, hash } = computeCodexHookTrust(event, { keySource, command, timeoutSec: 5, groupIndex, statusMessage });
        next = upsertCodexHookTrust(next, key, hash);
        if (requireTrust && codexHookStateOf(parseToml(next))[key]?.trusted_hash !== hash) {
          throw new Error(`the native trust record for ${event} could not be written; the approved source is kept`);
        }
        if (disabled && state[key]?.enabled === undefined) {
          next = upsertCodexHookDisabled(next, key);
          if (codexHookStateOf(parseToml(next))[key]?.enabled !== false) applied = false;
        }
      }
      if (requireTrust && !applied) throw new Error(`the native disable for ${event} could not be written; the previous source is kept`);
      if (applied) remainingDisables.delete(event);
    }
    return next;
  }

  // Only a removed OpenRig activity group's explicit disable waits here. Native
  // position keys belong to live groups; this per-home record survives a source switch.
  private readParkedActivityHookDisables(configPath: string, throwOnError = false): Set<string> {
    const file = nodePath.join(nodePath.dirname(configPath), ".openrig-activity-hook-disables.json");
    try {
      const saved = readOwnedCodexRecord(file);
      return saved === undefined ? new Set() : parseParkedActivityHookDisables(saved);
    } catch (err) {
      if (throwOnError) throw err;
      console.error(`[openrig] activity-hook choice read warning: ${file}: ${(err as Error).message}`);
      return new Set();
    }
  }

  /** Read the same activity-choice carriers as the writers. Unknown is not a choice to turn an existing mirror on. */
  private openRigActivityEventsOff(configPath: string): Set<string> | undefined {
    try {
      const off = new Set(this.readParkedActivityHookDisables(configPath, true));
      const document = parseToml(this.fs.exists(configPath) ? this.fs.readFile(configPath) : "");
      const state = codexHookStateOf(document);
      const hooksPath = nodePath.join(nodePath.dirname(configPath), "hooks.json");
      let json: { hooks: Record<string, unknown[]> } | null = null;
      if (this.fs.exists(hooksPath)) {
        json = parseCodexHooksJson(this.fs.readFile(hooksPath));
        if (!json) throw new Error("hooks.json is not a recognized hook configuration");
      }
      for (const event of OPENRIG_ACTIVITY_HOOK_EVENTS) {
        const label = CODEX_HOOK_EVENT_KEY_LABEL[event];
        if (openRigActivityOff(state, label, codexHookSourcePaths(configPath), openRigInlineGroupIndex(document, event))
          || openRigActivityOff(state, label, codexHookSourcePaths(hooksPath), (json?.hooks[event] ?? []).findIndex(isOpenRigActivityGroup))) {
          off.add(event);
        }
      }
      return off;
    } catch (err) {
      console.error("[openrig] activity-hook choice read warning: existing relay mirrors kept unchanged: " + (err as Error).message);
      return undefined;
    }
  }

  /** P1, for a restore pass that returns before the installer's own reads: the same layers, and only where the plugin is allowed. */
  private reconcileActivityMirrorsInHome(codexHome: string, home?: string): string | undefined {
    const readLayers = (): CodexConfigLayerRead[] => codexReadableConfigLayers(codexHome, this.codexSystemConfigDir).map((layer) => {
      if (!this.fs.exists(layer.path)) return { ...layer, state: "absent" as const };
      try { return { ...layer, state: "read" as const, content: this.fs.readFile(layer.path) }; }
      catch (error) { return { ...layer, state: "unreadable" as const, reason: (error as Error).message }; }
    });
    if (codexCorePluginEnablement(readLayers()).decision !== "allow") return;
    return this.reconcileActivityMirrors(this.resolveCodexConfigPath(home), readLayers);
  }

  /**
   * P1: keep each openrig-core activity relay mirroring the person's activity-hook choice, for a grant OpenRig owns. A relay
   * whose event is off and that still holds exactly OpenRig's owned grant is set `enabled = false` (trusted, so no review asks
   * about it), and recorded as OpenRig's mirror. A recorded mirror whose event is on again, and that still holds exactly that
   * mirror, is turned back on. Anything else is the person's (or Codex's) and is kept; a recorded mirror that changed stops
   * being OpenRig's. No owned record: nothing is touched. Read before write: a concurrent change to the file or a layer wins.
   * Returns why a check or a due change couldn't be made this pass, for the pass's report; nothing is stopped.
   */
  private reconcileActivityMirrors(configPath: string, readLayers: () => CodexConfigLayerRead[]): string | undefined {
    const record = readOwnedCodexApproval(configPath);
    if (!record) return;
    const layers = readLayers();
    const unreadable = layers.find((layer) => layer.state === "unreadable");
    if (unreadable) return `the activity-hook relay mirrors weren't checked: ${unreadable.path} couldn't be read`;
    const before = this.fs.exists(configPath) ? this.fs.readFile(configPath) : "";
    let expected: { hooks?: { state?: CodexHookState } };
    let others: unknown[];
    try {
      expected = parseToml(before) as { hooks?: { state?: CodexHookState } };
      others = layers.filter((layer) => layer.state === "read" && layer.path !== configPath).map((layer) => parseToml((layer as { content: string }).content));
    } catch { return "the activity-hook relay mirrors weren't checked: a Codex config layer isn't valid TOML"; }
    const state = codexHookStateOf(expected);
    const off = this.openRigActivityEventsOff(configPath);
    if (!off) return "the activity-hook relay mirrors were left as they are: the activity-hook choice couldn't be read";
    const mirrors: Record<string, string> = { ...(record.mirrors ?? {}) };
    let content = before;
    const only = (value: Record<string, unknown>, fields: string[]) => Object.keys(value).every((field) => fields.includes(field));
    for (const event of OPENRIG_ACTIVITY_HOOK_EVENTS) {
      const key = `${CODEX_CORE_PLUGIN_KEY}:hooks/codex.json:${CODEX_HOOK_EVENT_KEY_LABEL[event]}:0:0`;
      // A choice for this relay in another layer (a profile, say) is the person's.
      if (others.some((doc) => holdsHookStateKey(doc, key))) { delete mirrors[key]; continue; }
      const current = state[key];
      const owned = record.declarations[key];
      if (!owned) continue; // A partial record is no ownership of the other relay keys.
      const contentApprovalMatches = current?.trusted_content_hash === undefined || current?.trusted_content_hash === record.contentHash;
      const holdsGrant = !!current && current.trusted_hash === owned && current.enabled === undefined
        && contentApprovalMatches && only(current, ["trusted_hash", "trusted_content_hash"]);
      const holdsMirror = !!current && current.trusted_hash === owned && current.enabled === false
        && contentApprovalMatches
        && only(current, ["trusted_hash", "trusted_content_hash", "enabled"]);
      if (mirrors[key] && !holdsMirror) { delete mirrors[key]; continue; }
      if (off.has(event) && !mirrors[key] && holdsGrant) {
        content = upsertCodexHookDisabled(content, key);
        current!.enabled = false;
        mirrors[key] = event;
      } else if (!off.has(event) && mirrors[key] && holdsMirror) {
        content = removeCodexHookEnabled(content, key);
        delete current!.enabled;
        delete mirrors[key];
      }
    }
    const recorded = JSON.stringify(record.mirrors ?? {}) === JSON.stringify(mirrors);
    if (content === before && recorded) return;
    const notWritten = (why: string) => `a due activity-hook relay mirror change wasn't written: ${why}`;
    try { if (!sameToml(parseToml(content), expected)) return notWritten("config.toml couldn't be edited without changing other settings"); }
    catch { return notWritten("config.toml couldn't be edited without changing other settings"); }
    const latestOff = this.openRigActivityEventsOff(configPath);
    if (!latestOff || !isDeepStrictEqual(latestOff, off)) return notWritten("the activity-hook choice changed during this pass; the next pass applies it");
    if (this.fs.readFile(configPath) !== before || !isDeepStrictEqual(readLayers(), layers)) {
      return notWritten("the Codex config changed during this pass; the next pass applies it");
    }
    const { mirrors: _previous, ...rest } = record;
    this.writeCodexConfigWithOwnedApproval(configPath, before, content,
      { ...rest, ...(Object.keys(mirrors).length > 0 ? { mirrors } : {}) });
    return undefined;
  }

  /** A failed record write must not orphan a mirror. Restore only bytes that are still our write; a concurrent edit wins.
   *  Both writes are recorded for the person (writeCodexConfig), so a write that was put back reports nothing. */
  private writeCodexConfigWithOwnedApproval(configPath: string, before: string, content: string, approval: OwnedApproval): void {
    if (content !== before) this.writeCodexConfig(configPath, content);
    try {
      recordOwnedCodexApproval(configPath, approval);
    } catch (error) {
      if (content !== before && this.fs.readFile(configPath) === content) this.writeCodexConfig(configPath, before);
      throw error;
    }
  }

  private writeParkedActivityHookDisables(configPath: string, disabled: Set<string>, onWrite?: (file: string, content: string | undefined) => void): boolean {
    const file = nodePath.join(nodePath.dirname(configPath), ".openrig-activity-hook-disables.json");
    try {
      const saved = readOwnedCodexRecord(file);
      if (saved !== undefined) parseParkedActivityHookDisables(saved);
      const next = disabled.size ? `${JSON.stringify({ schema: 1, disabledEvents: [...disabled].sort() }, null, 2)}\n` : undefined;
      onWrite?.(file, next);
      writeOwnedCodexRecord(file, next);
      return true;
    } catch (err) {
      console.error(`[openrig] activity-hook choice write warning: ${file}: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * OPR.0.4.1.10 B3 — durable disable. When runtime.codex.hooks_enabled is false, strip the
   * OpenRig-managed activity-hooks sentinel block from ~/.codex/config.toml so a seat that was
   * previously provisioned with hooks does not keep firing them after the operator disables.
   * Removes ONLY the managed block — preserves any user-owned hooks and leaves [features].hooks
   * (the Codex 0.139 default) intact. Idempotent; no-op when the config or the block is absent.
   */
  removeCodexActivityHooks(home?: string): void {
    this.removeCodexActivityHooksFromSource(home, "both");
  }

  /**
   * `own.keys`: the config and hooks.json paths Codex keys this home's hook state by, when the files are read and written
   * elsewhere (runtime-config's plan works on a copy). `own.exact`: only OpenRig's inline groups exactly as it writes them
   * leave (runtime-config's removal of OpenRig's unchanged additions); the general remover takes any inline group that
   * runs nothing but OpenRig's relay.
   */
  private removeCodexActivityHooksFromSource(home: string | undefined, source: "inline" | "json" | "both", onWrite?: (file: string, content: string | undefined) => void,
    own: { keys?: { config: string; hooks: string }; exact?: boolean } = {}): void {
    const configPath = this.resolveCodexConfigPath(home);
    const hooksPath = nodePath.join(nodePath.dirname(configPath), "hooks.json");
    const configKeys = own.keys?.config ?? configPath, hooksKeys = own.keys?.hooks ?? hooksPath;
    let existing = this.fs.exists(configPath) ? this.fs.readFile(configPath) : null;
    const current = this.activityRelayPath ? `node "${this.activityRelayPath}"` : undefined;
    const ours = (group: unknown) => own.exact ? isExactOpenRigInlineGroup(group, current) : runsOnlyOpenRigRelay(group, current);
    let updated = existing === null ? null : source === "json" ? existing : stripCodexActivityHooks(existing, current, ours);
    if (existing !== null && updated !== existing && !changesOnlyOpenRigActivityHooks(existing, updated!, current, ours)) {
      console.error(`[openrig] codex activity hook removal skipped for ${configPath}: it can't be read as TOML, or removing OpenRig's hooks would change anything else; left untouched`);
      updated = existing;
    }
    let parked = this.readParkedActivityHookDisables(configPath);
    if (existing !== null && updated !== null && updated !== existing) {
      // Stripping an inline group also frees its native position. Move later
      // groups' state with them, rather than leaving our disable for a new user hook.
      try {
        const parkedPath = nodePath.join(nodePath.dirname(configPath), ".openrig-activity-hook-disables.json");
        const savedParked = readOwnedCodexRecord(parkedPath);
        const before = parseToml(existing) as { hooks?: Record<string, unknown> };
        const expected = parseToml(updated) as { hooks?: Record<string, unknown> };
        const beforeState = codexHookStateOf(before);
        const nextParked = new Set(parked);
        let config = updated;
        for (const event of OPENRIG_ACTIVITY_HOOK_EVENTS) {
          const groups = before.hooks?.[event];
          if (!Array.isArray(groups)) continue;
          const kept = groups.flatMap((group, index) => ours(group) ? [] : [index]);
          if (kept.length === groups.length || !isDeepStrictEqual(expected.hooks?.[event] ?? [], kept.map(index => groups[index]))) continue;
          const newIndexOf = (index: number) => index >= groups.length ? index : kept.indexOf(index) < 0 ? null : kept.indexOf(index);
          for (const source of codexHookSourcePaths(configKeys)) {
            const prefix = `${source}:${CODEX_HOOK_EVENT_KEY_LABEL[event]}:`;
            if (groups.some((group, index) => ours(group) && beforeState[`${prefix}${index}:0`]?.enabled === false)) nextParked.add(event);
            config = rekeyCodexHookStateText(config, prefix, newIndexOf);
            if (expected.hooks?.state) expected.hooks.state = rekeyCodexHookState(codexHookStateOf(expected), prefix, newIndexOf);
          }
        }
        if (!sameToml(withoutEmptyHookTables(parseToml(config)), withoutEmptyHookTables(expected))) throw new Error("inline activity-hook state couldn't be moved exactly");
        if (!this.writeParkedActivityHookDisables(configPath, nextParked, onWrite) && nextParked.size > 0) {
          throw new Error("the captured disable could not be saved");
        }
        try { onWrite?.(configPath, config); this.writeCodexConfig(configPath, config); }
        catch (error) {
          // These inline groups are still live. Their newly captured disables must not outlive a failed removal.
          writeOwnedCodexRecord(parkedPath, savedParked);
          throw error;
        }
        parked = nextParked;
        existing = config;
        updated = config;
      } catch (err) {
        if (onWrite) throw err; // A migration must roll back even when a source write committed before reporting failure.
        console.error(`[openrig] codex activity hook removal skipped for ${configPath}: ${(err as Error).message}; left untouched`);
        updated = existing;
      }
    }
    if (source !== "inline" && this.fs.exists(hooksPath)) {
      // Only OpenRig's groups leave. Codex keys trust and disables by position, so each later group's state moves with it.
      try {
        const original = this.fs.readFile(hooksPath);
        const document = parseCodexHooksJson(original);
        const keySources = codexHookSourcePaths(hooksKeys);
        let config = updated ?? "";
        const expected = parseToml(config) as { hooks?: { state?: CodexHookState } };
        const nextParked = new Set(parked);
        for (const event of OPENRIG_ACTIVITY_HOOK_EVENTS) {
          const groups = document.hooks[event];
          if (!groups) continue;
          const kept = groups.flatMap((group, index) => isOpenRigActivityGroup(group) ? [] : [index]);
          if (kept.length === groups.length) continue;
          const newIndexOf = (index: number) => {
            if (index >= groups.length) return index; // Stale or unfamiliar state is not one of the groups we removed.
            const at = kept.indexOf(index);
            return at < 0 ? null : at;
          };
          for (const keySource of keySources) {
            const prefix = `${keySource}:${CODEX_HOOK_EVENT_KEY_LABEL[event]}:`;
            // Capture the removed group's choice before rekeying. No native
            // position is reserved while OpenRig is absent.
            const disabled = groups.some((group, index) => isOpenRigActivityGroup(group)
              && codexHookStateOf(expected)[`${prefix}${index}:0`]?.enabled === false);
            config = rekeyCodexHookStateText(config, prefix, newIndexOf);
            if (expected.hooks?.state) expected.hooks.state = rekeyCodexHookState(expected.hooks.state, prefix, newIndexOf);
            if (disabled) nextParked.add(event);
          }
          if (kept.length > 0) document.hooks[event] = kept.map((index) => groups[index]!);
          else delete document.hooks[event];
        }
        if (!sameToml(withoutEmptyHookTables(parseToml(config)), withoutEmptyHookTables(expected))) {
          throw new Error("its hooks' trust records couldn't be moved exactly");
        }
        const json = `${JSON.stringify(document, null, 2)}\n`;
        if (!this.writeParkedActivityHookDisables(configPath, nextParked, onWrite) && nextParked.size > 0) {
          throw new Error("the captured disable could not be saved");
        }
        if (json !== original) { onWrite?.(hooksPath, json); this.writeCodexConfig(hooksPath, json); }
        if (updated !== null) updated = config;
      } catch (err) {
        if (onWrite) throw err; // A migration must roll back even when a source write committed before reporting failure.
        console.error(`[openrig] codex activity hook removal skipped for ${hooksPath}: ${(err as Error).message}; left untouched`);
      }
    }
    if (existing !== null && updated !== null && updated !== existing) {
      onWrite?.(configPath, updated);
      this.writeCodexConfig(configPath, updated);
    }
  }

  /**
   * What OpenRig can show it wrote into one Codex home, and an explicit removal of only that. Read only unless `apply`
   * is the id of the preview it returns, computed again now: then it keeps a copy of each file it changes under
   * `backupRoot`, writes the previewed text, and runs Codex's own commands to take out OpenRig's team plugin and its
   * marketplace. It takes out OpenRig's activity hooks (its own remover, which leaves anything else untouched), the stock
   * MCP fragment's tables when they still hold exactly what OpenRig wrote, and the openrig-core plugin when its
   * marketplace is OpenRig's. Edited, ambiguous and the person's own entries stay, each with why, and nothing changes
   * while a seat still uses that home. Nothing calls it by itself.
   */
  async ownAdditions(home: string, opts: { apply?: string; backupRoot?: string } = {}): Promise<CodexHomeAdditions> {
    return this.withConfigLock(async () => {
      const plan = await this.planOwnAdditionsRemoval(home);
      if (opts.apply === undefined) return plan.report;
      if (opts.apply !== plan.report.preview.id) return { ...plan.report, previewChanged: true as const };
      const changed = plan.files.filter((file) => file.before !== file.after);
      let backup: string | null = null;
      if (changed.length > 0 || plan.commands.length > 0) {
        backup = nodePath.join(opts.backupRoot ?? nodePath.join(os.tmpdir(), "openrig-codex-config-backups"), `${new Date().toISOString().replace(/[:.]/g, "-")}-${plan.report.preview.id.slice(0, 8)}`);
        fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
        for (const file of plan.files) {
          if (file.before !== null) fs.writeFileSync(nodePath.join(backup, nodePath.basename(file.file)), file.before, { mode: 0o600, flag: "wx" });
        }
        fs.writeFileSync(nodePath.join(backup, "README.txt"), `Copies of ${plan.files.filter((f) => f.before !== null).map((f) => f.file).join(", ")}`
          + ` as they were before rig runtime-config remove (${plan.report.preview.id}) changed them.\n`, { mode: 0o600 });
      }
      const written: string[] = [];
      for (const file of changed) {
        if (nodePath.basename(file.file) === ".openrig-activity-hook-disables.json") writeOwnedCodexRecord(file.file, file.after ?? undefined);
        else if (file.after === null) fs.rmSync(file.file, { force: true });
        else this.writeCodexConfig(file.file, file.after);
        written.push(file.file);
      }
      const env: NodeJS.ProcessEnv = codexPluginChildEnv(process.env, { codexHome: home, launchPath: this.launchPath });
      const commands: Array<{ command: string; ok: boolean; detail?: string }> = [];
      for (const args of plan.commands) {
        const ran = await this.runCodexCli(args, env);
        const detail = (ran.stderr || ran.stdout).trim();
        commands.push({ command: `codex ${args.join(" ")}`, ok: ran.status === 0, ...(ran.status !== 0 ? { detail: detail || `exit ${ran.status}` } : {}) });
      }
      return { ...plan.report, applied: { backup, written, commands } };
    });
  }

  /** The report on one Codex home and its removal's files and commands, read now. */
  private async planOwnAdditionsRemoval(home: string): Promise<{ report: CodexHomeAdditions;
    files: Array<{ file: string; before: string | null; after: string | null }>; commands: string[][] }> {
    const configPath = nodePath.join(home, "config.toml");
    const hooksPath = nodePath.join(home, "hooks.json");
    const disablesPath = nodePath.join(home, ".openrig-activity-hook-disables.json");
    const read = (file: string) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
    const before = { config: read(configPath), hooks: read(hooksPath), disables: read(disablesPath) };
    const removable: CodexHomeItem[] = [];
    const kept: Array<CodexHomeItem & { why: string }> = [];
    // Who still uses this home: each Codex seat's next launch (its own home, else the daemon's), and each running Codex
    // process of a seat, which keeps the home it started in when the seat's saved home changes for its next launch.
    const seats: string[] = [];
    const target = realPathOf(home);
    // A seat whose home can't be read, or a list that can't be read, counts as using this home: then nothing is taken out,
    // and the reason says it's unknown whether they use it.
    const unread = new Set<string>();
    const mayUse = (entry: string) => { seats.push(entry); unread.add(entry); };
    let listed: CodexSeatRecord[];
    try { listed = await Promise.resolve(this.listCodexSeats?.() ?? []); }
    catch { listed = []; mayUse("OpenRig's Codex seats (their list couldn't be read)"); }
    for (const seat of listed) {
      let seatHome: string;
      try { seatHome = this.homeFor({ nodeId: seat.nodeId }) ?? nodePath.join(this.fs.homedir ?? os.homedir(), ".codex"); }
      catch { mayUse(`${seat.tmuxSession ?? seat.nodeId} (its Codex home couldn't be read)`); continue; }
      if (realPathOf(seatHome) === target) seats.push(seat.tmuxSession ?? seat.nodeId);
    }
    // The running processes, through the same check an openrig-core upgrade waits on; a process whose home can't be read
    // counts as using this one.
    const live = await this.codexSeatsRunningIn(home, undefined);
    for (const session of live.running) if (!seats.includes(session)) seats.push(session);
    for (const session of live.unknown) mayUse(session.includes(" (") ? session : `${session} (whether its running Codex uses this home couldn't be read)`);
    if (live.unlisted && !seats.some((seat) => seat.startsWith("OpenRig's Codex seats"))) mayUse("OpenRig's Codex seats (their list couldn't be read)");
    // OpenRig's activity hooks: its own remover, run on a copy of the files in a scratch folder, keyed by this home's own
    // paths (Codex keys hook trust and off switches by them), and taking only groups exactly as OpenRig writes them.
    let after = { ...before };
    const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-codex-additions-"));
    try {
      for (const [file, text] of [[configPath, before.config], [hooksPath, before.hooks], [disablesPath, before.disables]] as const) {
        if (text !== null) fs.writeFileSync(nodePath.join(scratch, nodePath.basename(file)), text, { mode: 0o600 });
      }
      const realFs = { readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: (p: string, c: string) => fs.writeFileSync(p, c),
        exists: (p: string) => fs.existsSync(p), mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); }, homedir: scratch };
      const log = console.error;
      console.error = () => {};
      try {
        new CodexRuntimeAdapter({ tmux: this.tmux, fsOps: realFs, activityRelayPath: this.activityRelayPath, codexSystemConfigDir: this.codexSystemConfigDir })
          .removeCodexActivityHooksFromSource(scratch, "both", undefined, { keys: { config: configPath, hooks: hooksPath }, exact: true });
      } finally { console.error = log; }
      const readScratch = (name: string) => read(nodePath.join(scratch, name));
      after = { config: readScratch("config.toml"), hooks: readScratch("hooks.json"), disables: readScratch(".openrig-activity-hook-disables.json") };
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
    const hooksFile = before.hooks !== after.hooks ? hooksPath : configPath;
    const current = this.activityRelayPath ? `node "${this.activityRelayPath}"` : undefined;
    const removedEvents = OPENRIG_ACTIVITY_HOOK_EVENTS.filter((event) => openRigActivityGroupCount(before, event, current) > openRigActivityGroupCount(after, event, current));
    if (removedEvents.length > 0) {
      removable.push({ what: removedEvents.length === OPENRIG_ACTIVITY_HOOK_EVENTS.length
        ? "OpenRig's four activity hooks (SessionStart, UserPromptSubmit, Stop and PermissionRequest) and their trust"
        : `OpenRig's activity hook${removedEvents.length === 1 ? "" : "s"} for ${listWords(removedEvents)}, and ${removedEvents.length === 1 ? "its" : "their"} trust`, file: hooksFile });
    }
    // A group that runs OpenRig's relay but was changed since OpenRig wrote it (a timeout, a matcher, a status) is the
    // person's now, and stays.
    const edited = editedOpenRigActivityGroups(after, current);
    for (const { event, file } of edited) {
      kept.push({ what: `OpenRig's ${event} activity hook`, file: file === "json" ? hooksPath : configPath,
        why: "it was changed since OpenRig wrote it (it's no longer exactly what OpenRig writes), so it's yours now and stays" });
    }
    const relayLeft = [after.config, after.hooks].some((text) => text?.includes(OPENRIG_ACTIVITY_HOOKS_BEGIN) || text?.includes("activity-relay.cjs"));
    if (relayLeft && edited.length === 0) kept.push({ what: "OpenRig's activity hooks", file: hooksFile, why: "taking them out would change something else in that file, so they stay" });
    // The stock MCP fragment, between its markers, when its tables still hold exactly what OpenRig wrote.
    const configText = after.config;
    if (configText !== null) {
      const stock = readStockCodexFragment();
      const result = stock === null ? { state: "absent" as const } : removeManagedCodexConfigFragment(configText, STOCK_CODEX_FRAGMENT_ID, stock);
      if (result.state === "removed") {
        after.config = result.next;
        removable.push({ what: "the MCP servers exa and context7 (OpenRig's stock config fragment)", file: configPath });
      } else if (result.state === "edited") {
        kept.push({ what: `OpenRig's config fragment ${STOCK_CODEX_FRAGMENT_ID} (the MCP servers exa and context7)`, file: configPath, why: result.why });
      }
      for (const id of new Set([...configText.matchAll(/^# BEGIN OPENRIG MANAGED CODEX CONFIG FRAGMENT: (\S+)\s*$/gm)].map((m) => m[1]!))) {
        if (id !== STOCK_CODEX_FRAGMENT_ID) kept.push({ what: `a team's config fragment ${id}`, file: configPath,
          why: "OpenRig keeps no copy of what it wrote there, so it can't tell your changes from its own" });
      }
    }
    // The team plugin, through Codex's own commands, when its marketplace is OpenRig's.
    const commands: string[][] = [];
    let doc: Record<string, unknown> = {};
    try { doc = configText === null ? {} : parseToml(configText) as Record<string, unknown>; } catch { /* an unreadable config: nothing more to read */ }
    const plugins = (doc["plugins"] ?? {}) as Record<string, unknown>;
    const recorded = recordedMarketplaceSource(configText);
    const pluginDir = this.resolveCorePluginDir?.();
    const ours = typeof recorded === "string" && pluginDir !== undefined && realPathOf(recorded) === realPathOf(nodePath.dirname(pluginDir));
    if (recorded !== undefined && ours) {
      removable.push({ what: `OpenRig's team plugin ${CODEX_CORE_PLUGIN_KEY} and its ${CODEX_CORE_MARKETPLACE} marketplace, through Codex's own commands`, file: configPath });
      if (Object.hasOwn(plugins, CODEX_CORE_PLUGIN_KEY)) commands.push(["plugin", "remove", CODEX_CORE_PLUGIN_KEY]);
      commands.push(["plugin", "marketplace", "remove", CODEX_CORE_MARKETPLACE]);
    } else if (recorded !== undefined) {
      kept.push({ what: `the ${CODEX_CORE_MARKETPLACE} marketplace`, file: configPath, why: "its source isn't OpenRig's plugins folder here, so it may be someone else's" });
    } else if (Object.hasOwn(plugins, CODEX_CORE_PLUGIN_KEY)) {
      kept.push({ what: `${CODEX_CORE_PLUGIN_KEY}`, file: configPath, why: `its ${CODEX_CORE_MARKETPLACE} marketplace isn't configured here, so Codex's own removal can't name it` });
    }
    // What OpenRig writes but can't tell apart from the person's.
    const features = doc["features"] as Record<string, unknown> | undefined;
    if (features && (features["hooks"] !== undefined || features["codex_hooks"] !== undefined)) {
      kept.push({ what: `[features] ${features["hooks"] !== undefined ? "hooks" : "codex_hooks"} = ${String(features["hooks"] ?? features["codex_hooks"])}`, file: configPath,
        why: "Codex's own setting: OpenRig turns it on for its hooks, and your own hooks may need it too, so it stays" });
    }
    if (doc["projects"] && typeof doc["projects"] === "object") {
      kept.push({ what: "[projects] trust entries", file: configPath,
        why: "OpenRig trusts each seat's folder there, and that can't be told apart from trust you gave, so they stay" });
    }
    if (fs.existsSync(codexToolHookRecordPath(configPath))) {
      kept.push({ what: "a team's declared tool hooks", file: configPath, why: "they change with the seats that declare them, at those seats' starts" });
    }
    if (configText?.includes(`"${CODEX_CORE_PLUGIN_KEY}:`) && commands.length > 0) {
      kept.push({ what: `the trust Codex recorded for ${CODEX_CORE_PLUGIN_KEY}'s hooks`, file: configPath, why: "it does nothing once the plugin is gone, and your own choices may be among it" });
    }
    // While a seat still uses this home, or may, everything OpenRig wrote stays.
    let files = [
      { file: configPath, before: before.config, after: after.config },
      { file: hooksPath, before: before.hooks, after: after.hooks },
      { file: disablesPath, before: before.disables, after: after.disables },
    ].filter((file) => file.before !== null || file.after !== null);
    let planned = commands;
    if (seats.length > 0) {
      const using = seats.filter((seat) => !unread.has(seat)), unsure = seats.filter((seat) => unread.has(seat));
      const uses = using.length > 0 ? `${using.join(", ")} still ${using.length === 1 ? "uses" : "use"} this Codex home` : "";
      const whether = unsure.length > 0 ? `it's unknown whether ${uses ? "it's also" : "this Codex home is"} used by ${unsure.join(", ")}` : "";
      const why = `${[uses, whether].filter(Boolean).join(", and ")}, so what OpenRig wrote here stays`
        + (unsure.length === 0 ? ` for ${using.length === 1 ? "it" : "them"}` : "");
      kept.unshift(...removable.splice(0).map((item) => ({ ...item, why })));
      files = files.map((file) => ({ ...file, after: file.before }));
      planned = [];
    }
    const preview = { id: codexHomeChangeId(home, files, planned.map((args) => args.join(" "))),
      files: files.filter((file) => file.before !== file.after).map((file) => ({ file: file.file, lines: lineChanges(file.before ?? "", file.after ?? "") })),
      commands: planned.map((args) => `codex ${args.join(" ")}`) };
    return { report: { home, seats, removable, kept, preview }, files, commands: planned };
  }

  async listInstalled(binding: NodeBinding): Promise<InstalledResource[]> {
    const results: InstalledResource[] = [];
    const skillsDir = binding.seatSkillsRoot ?? nodePath.join(binding.cwd, ".agents", "skills");
    if (this.fs.exists(skillsDir) && this.fs.listFiles) {
      for (const file of new Set(this.fs.listFiles(skillsDir).map(file => file.split(/[\\/]/)[0]!))) {
        results.push({ effectiveId: resourceIdFromDirectoryName(file), category: "skill", installedPath: nodePath.join(skillsDir, file) });
      }
    }
    return results;
  }

  async project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult> {
    if (binding.guidanceLaunchInstructions && binding.tmuxSession) {
      this.launchInstructions.set(binding.tmuxSession, new Map());
      this.sentLaunchGuidance.delete(binding.tmuxSession);
    }
    const guidance = trackGuidanceWrites(this.fs);
    const projected: string[] = [];
    const warnings: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ effectiveId: string; error: string }> = [];
    const toolHooks: { hooks: CodexToolHook[]; problems: string[] } = { hooks: [], problems: [] };

    for (const entry of plan.entries) {
      if (entry.category === "runtime_resource" && entry.resourceType === CODEX_TOOL_HOOKS_RESOURCE) {
        // Only read here. prepareLaunch writes them, and a declaration that can't be used is a warning, not a failed launch.
        try { toolHooks.hooks.push(...parseCodexToolHooks(this.fs.readFile(entry.absolutePath))); projected.push(entry.effectiveId); }
        catch (err) { toolHooks.problems.push(`'${entry.effectiveId}' (${entry.absolutePath}): ${(err as Error).message}`); skipped.push(entry.effectiveId); }
        continue;
      }
      try {
        if (entry.classification === "no_op") {
          if (entry.category === "skill" && binding.seatSkillsRoot && !binding.seatSkillsRefused) {
            recordUnchangedSeatSkillFollowing(binding.seatSkillsRoot, entry.effectiveId,
              entry.onRestore === "follow_source" ? entry.absolutePath : undefined);
          }
          skipped.push(entry.effectiveId);
          continue;
        }
        const didProject = this.projectEntry(entry, binding, warnings, guidance.files);
        if (didProject) {
          projected.push(entry.effectiveId);
        } else {
          skipped.push(entry.effectiveId);
        }
      } catch (err) {
        failed.push({ effectiveId: entry.effectiveId, error: (err as Error).message });
      }
    }

    // An empty plan counts too: a seat may have stopped declaring the only thing it had. An exact restore also projects
    // nothing, and its launch is a resume, which leaves the hooks alone. Run apart from an adapter, this has no launch to
    // hand them to.
    const toolHookSeat = binding.nodeId ?? binding.tmuxSession;
    if (toolHookSeat) this.declaredToolHooks?.set(toolHookSeat, toolHooks);
    recordCodexGuidanceWrite(binding.codexGuidance, nodePath.join(binding.cwd, "AGENTS.md"), guidance.bytes);
    return { projected, skipped, failed, ...(warnings.length ? { warnings } : {}) };
  }

  async deliverStartup(files: ResolvedStartupFile[], binding: NodeBinding, _sendInteractiveText?: (text: string) => Promise<void>,
    beforeTyping?: () => Promise<void>): Promise<StartupDeliveryResult> {
    try { this.ensureManagedBootstrap(binding); } catch (err) {
      console.error(`[openrig] codex bootstrap warning: ${(err as Error).message}`);
    }

    const guidance = trackGuidanceWrites(this.fs);
    const warnings: string[] = [];
    let delivered = 0;
    const failed: Array<{ path: string; error: string }> = [];

    for (const file of files) {
      try {
        const content = this.fs.readFile(file.absolutePath);
        const hint = file.deliveryHint === "auto" ? this.detectDeliveryHint(file.path, content, file.orientation) : file.deliveryHint;

        switch (hint) {
          case "guidance_merge": {
            const merged = this.placeGuidance(guidance.files, binding, file.path, content, warnings);
            if (!merged) continue; // rig-role skip: do not count as delivered
            break;
          }
          case "skill_install": {
            const targetDir = nodePath.join(binding.seatSkillsRoot ?? nodePath.join(binding.cwd, ".agents", "skills"), nodePath.basename(nodePath.dirname(file.absolutePath)));
            const skillTarget = nodePath.join(targetDir, nodePath.basename(file.path));
            // OPR.0.7.0.13: never write through a link out of the seat's storage.
            const refusal = binding.seatSkillsRoot ? binding.seatSkillsRefused ?? seatSkillWriteRefusal(binding.seatSkillsRoot, skillTarget) : undefined;
            if (refusal) { warnings.push(`skill_install: ${refusal}`); continue; }
            if (insideMissingFolder(targetDir, binding.cwd, this.folderPresent)) { warnings.push(`${file.path}: not written, because ${binding.cwd} doesn't exist on this machine`); continue; }
            this.fs.mkdirp(targetDir);
            this.fs.writeFile(skillTarget, content);
            if (binding.seatSkillsRoot) recordSeatSkillWrite(binding.seatSkillsRoot, skillTarget, file.absolutePath, content);
            break;
          }
          case "send_text": {
            if (binding.tmuxSession) {
              await beforeTyping?.();
              const textResult = await this.tmux.sendText(binding.tmuxSession, content);
              if (!textResult.ok) throw new Error(textResult.message);
              await this.sleep(200);
              const submitResult = await this.tmux.sendKeys(binding.tmuxSession, ["Enter"]);
              if (!submitResult.ok) throw new Error(submitResult.message);
            }
            break;
          }
        }
        delivered++;
      } catch (err) {
        if (file.required) {
          failed.push({ path: file.path, error: (err as Error).message });
        }
      }
    }

    recordCodexGuidanceWrite(binding.codexGuidance, nodePath.join(binding.cwd, "AGENTS.md"), guidance.bytes);
    return { delivered, failed, ...(warnings.length ? { warnings } : {}) };
  }

  /** No managed config writes, pane input, termination or bindings change here. */
  async preflightLaunch(
    binding: NodeBinding,
    opts?: { forkSource?: import("../domain/runtime-adapter.js").ForkSource },
  ): Promise<{ ok: true; warnings?: string[] } | { ok: false; error: string }> {
    if (binding.accountHome !== undefined && !this.seatLaunchEnvironment) {
      return { ok: false, error: "Isolated account-home launch support is unavailable; no agent started." };
    }
    if (binding.launchWrapper?.length && !this.seatLaunchEnvironment) {
      return { ok: false, error: "launch_wrapper support unavailable; no agent started." };
    }
    const decision = await this.checkFilesystemPolicy(binding);
    if (decision && !decision.ok) return decision;
    if (decision) {
      const profile = await this.checkProfileLoad(binding);
      if (!profile.ok) return profile;
      this.filesystemPreflight.set(binding, decision);
    }
    if (opts?.forkSource) {
      if (opts.forkSource.kind !== "native_id") {
        return {
          ok: false,
          error: `codex fork: ref.kind="${opts.forkSource.kind}" is not supported in v1; use ref.kind="native_id" with the prior conversation's thread id`,
        };
      }
      const forkParentId = opts.forkSource.value?.trim();
      if (!forkParentId) {
        return { ok: false, error: "codex fork: forkSource.value is required (parent native_id)" };
      }
      // A handover refuses here, before its predecessor stops, only what Codex itself would refuse at the fork (#5016).
      const codexVersionResult = await this.resolveLaunchCodexVersion(binding, this.homeFor(binding));
      const refusal = this.forkProfileRefusal(binding, binding.codexPermissions, codexVersionResult);
      if (refusal) return { ok: false, error: refusal };
      this.forkPolicyPreflight.set(binding, { forkParentId, codexVersionResult });
    }
    return !decision || decision.verified
      ? { ok: true }
      : { ok: true, warnings: [codexPolicyWarning(decision.reason)] };
  }

  /** The seat's codex_permissions as its launch emits them: a filesystem envelope that lets the seat write its working
   *  folder also names its git dirs as writable (withSeatGitDirs), from the resolver plain launches use. On an in-place
   *  restart a running Codex keeps the override it runs with when that is the saved envelope plus only git-dir write rules
   *  (runningSeatPermissions, which names two accepted limits), as a plain launch's add-dirs carry over. Any other
   *  difference is emitted fresh from the saved envelope, and the restart's drift check reports it. Every launch and
   *  in-place restart of such a seat runs git discovery, under the resolver's existing 5 s git timeout. */
  private async seatPermissions(binding: NodeBinding, running?: RunningCodexLaunch): Promise<CodexMemberPermissions | undefined> {
    const authored = binding.codexPermissions;
    if (!authored || !("filesystem" in authored)) return authored;
    const gitDirs = await this.resolveGitAddDirs(binding.cwd);
    const ran = running?.permissionsConfig !== undefined ? runningSeatPermissions(authored, running.permissionsConfig, gitDirs) : undefined;
    return ran ?? withSeatGitDirs(authored, gitDirs, binding.cwd);
  }

  /** The native-read preflight of the policy this launch emits (`permissions`, when the caller has it). */
  private async checkFilesystemPolicy(binding: NodeBinding, emitted?: CodexMemberPermissions): Promise<CodexFilesystemDecision | undefined> {
    const permissions = emitted ?? await this.seatPermissions(binding);
    if (!permissions || !("filesystem" in permissions)) return undefined;
    try {
      return await this.verifyFilesystemPolicy({ permissions, cwd: binding.cwd,
        codexHome: this.homeFor(binding), launchPath: this.launchPath, launchWrapper: binding.launchWrapper,
        codexConfigProfile: binding.codexConfigProfile?.trim() || undefined,
        ...(binding.codexGuidance ? { guidance: binding.codexGuidance } : {}) });
    } catch {
      return { ok: true, verified: false, reason: "Native Codex configuration reader failed" };
    }
  }

  private async checkProfileLoad(binding: NodeBinding): Promise<{ ok: true } | { ok: false; error: string }> {
    const profile = binding.codexConfigProfile?.trim();
    if (!profile) return { ok: true };
    const own = this.ownHome(binding);
    const probe = await (own ? this.verifyProfilePreflight(profile, binding.cwd, own) : this.verifyProfilePreflight(profile, binding.cwd));
    return probe.ok ? { ok: true } : { ok: false, error: `${probe.error}${probe.migrationHint ? `\n  Fix: ${probe.migrationHint}` : ""}` };
  }

  async launchHarness(
    binding: NodeBinding,
    opts: { name: string; resumeToken?: string; forkSource?: import("../domain/runtime-adapter.js").ForkSource; beforeNativeDispatch?: () => boolean },
  ): Promise<HarnessLaunchResult> {
    if (binding.accountHome !== undefined && !this.seatLaunchEnvironment) {
      return { ok: false, error: "Isolated account-home launch support is unavailable; no agent started." };
    }
    if (binding.launchWrapper?.length && !this.seatLaunchEnvironment) {
      return { ok: false, error: "launch_wrapper support unavailable; no agent started." };
    }
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session bound — cannot launch Codex harness" };
    }

    if (opts.resumeToken && opts.forkSource) {
      return { ok: false, error: "resumeToken and forkSource are mutually exclusive — pick one" };
    }

    let forkParentId: string | undefined;
    if (opts.forkSource) {
      if (opts.forkSource.kind !== "native_id") {
        return {
          ok: false,
          error: `codex fork: ref.kind="${opts.forkSource.kind}" is not supported in v1; use ref.kind="native_id" with the prior conversation's thread id`,
        };
      }
      forkParentId = opts.forkSource.value?.trim();
      if (!forkParentId) {
        return { ok: false, error: "codex fork: forkSource.value is required (parent native_id)" };
      }
    }

    const updatePrompt: UpdatePromptAttempt = { handled: false };
    // Only a launch that starts a conversation may install the core plugin; a resume only completes a waiting upgrade.
    const mode = opts.forkSource ? "fork" : opts.resumeToken ? "resume" : "fresh";
    const prepared = await this.prepareLaunch(binding, opts.name, undefined, {
      corePlugin: opts.resumeToken ? "upgrade" : "install",
      mode,
      forkParentId,
    });
    if (!prepared.ok) return prepared;
    const { modelArg, effortArg, appliedLaunch, postureArg, queueStateDirArg, gitDirArg, seatFolderArg, omitResumeAddDirs, daemonArg, networkArg, loginShellArg } = prepared;
    const actionWarnings = opts.forkSource
      ? this.codexRootAndVersionWarnings("fork", forkParentId, binding, prepared)
      : opts.resumeToken
        ? this.codexRootAndVersionWarnings("resume", opts.resumeToken, binding, prepared)
        : [];
    const notices = [...(appliedLaunch.reason?.startsWith("policy not verified:") ? [appliedLaunch.reason] : []), ...prepared.warnings, ...actionWarnings];
    const policyNotice = notices.length > 0 ? { warnings: notices } : {};

    // Fork branch: `codex fork <parent_thread_id>`. Captures the NEW thread id
    // post-fork. Parent thread id is NOT persisted onto the new seat record
    // (identity-honesty bedrock).
    if (opts.forkSource) {
      const parentId = forkParentId!;
      // OPR.0.4.8.2: the FORK path uses the SAME posture decision (codexPostureArg) — YOLO forces
      // -s danger-full-access on every seat; otherwise the named profile, or OpenRig's explicit
      // -s workspace-write floor flag.
      // 0.5.2-07 A2-3: the FORK path threads the SPEC model too (fork-instantiate reverted it before).
      // The git dirs and the seat folder follow the parent id: ps flattens argv, so a path with a space placed before the
      // id would be read as the id when the fork is verified. -C names the seat's directory, as on a fresh launch and a
      // resume: without it, a parent recorded in another directory makes Codex ask which one to use.
      // Codex >= 0.178.0 refuses `--add-dir` on `codex fork` (#5016); prepareLaunch already left out the overrides it
      // refuses there too, and the launch's warnings name each one.
      const forkQueueStateDirArg = omitResumeAddDirs ? "" : queueStateDirArg;
      const forkGitDirArg = omitResumeAddDirs ? "" : gitDirArg;
      const forkSeatFolderArg = omitResumeAddDirs ? "" : seatFolderArg;
      const cmd = `codex${daemonArg}${postureArg}${networkArg}${loginShellArg}${modelArg}${effortArg} fork${forkQueueStateDirArg} ${shellQuote(parentId)} -C ${shellQuote(binding.cwd)}${forkGitDirArg}${forkSeatFolderArg}`;
      const staged = await this.seatCommand(binding, cmd);
      if (opts.beforeNativeDispatch && !opts.beforeNativeDispatch()) return { ok: false, error: "Selected history changed during Codex launch preparation; no native command was sent.", recovery: "attention_required" };
      // What this fork typed into the pane, so a notice about it reads only what came after it.
      let forkTyped: string | undefined;
      const forkSend = { execInScript: true, onInvocation: (typed: string) => { forkTyped = typed; } };
      const textResult = opts.beforeNativeDispatch
        ? await this.tmux.sendShellCommand(binding.tmuxSession, staged, () => { if (!opts.beforeNativeDispatch!()) throw new Error("Selected history changed before Codex input"); }, forkSend)
        : await this.tmux.sendShellCommand(binding.tmuxSession, staged, undefined, forkSend);
      if (!textResult.ok) {
        return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
      }
      prepared.commitRetainedAddDirs?.();
      await this.dismissSkippableCodexUpdatePrompt(binding.tmuxSession, updatePrompt, 8);
      if (updatePrompt.failure) return { ...updatePrompt.failure, ...policyNotice };
      // A handover keeps its own capture and checks (#1216). Any other fork saves an id and sends its
      // role only for the child `rig seat continue` would also verify: a foreground chain forking this
      // parent, whose own start-time-gated record supplies the id.
      const threadId = opts.forkSource.pendingIdAllowed
        ? await this.captureFreshThreadId(binding, updatePrompt)
        : await this.captureVerifiedForkId(binding, updatePrompt, parentId,
          resolveReadinessTimeoutMs(undefined, this.readinessSettings));
      const postCaptureFailure = (updatePrompt as UpdatePromptAttempt).failure;
      if (postCaptureFailure) return { ...postCaptureFailure, ...policyNotice };
      if (!threadId) {
        // For a handover a missed capture is pending metadata, not a failed launch: the fork returns
        // without a token and the handover's readiness checks still decide success. Any other fork
        // keeps its unsent context pending for `rig seat continue`, which verifies the child first.
        const missedNotice = await this.forkTableNotice(binding, prepared.codexVersionResult, notices, forkTyped);
        if (opts.forkSource.pendingIdAllowed) return { ok: true, appliedLaunch, ...missedNotice };
        return {
          ok: false,
          error: "codex fork: could not capture new post-fork thread id",
          recovery: "attention_required",
          forkIdentityPending: true,
          ...missedNotice,
        };
      }
      // A captured child whose composer is not ready keeps its unsent context pending, as above: `rig seat continue`
      // verifies this child before sending it.
      const composer = await this.tmux.prepareWindowsCodexComposer?.(binding.tmuxSession!);
      if (composer && !composer.ok) return { ok: false, error: composer.message, recovery: "attention_required", resumeToken: threadId, resumeType: "codex_id", forkIdentityPending: true, ...policyNotice };
      return { ok: true, resumeToken: threadId, resumeType: "codex_id", appliedLaunch, ...policyNotice };
    }

    // OPR.0.4.8.2: one posture decision (codexPostureArg) for the fresh launch too — YOLO forces
    // -s danger-full-access (overrides even a named profile); otherwise the named profile, or
    // OpenRig's explicit -s workspace-write floor flag.
    const cmd = opts.resumeToken
      // 0.5.2-07 A2-3: the pod-aware RESUME path threads the SPEC model too (reverted before — the
      // grounding map assumed codex parity with the claude adapter, but only fresh emitted -m).
      ? this.resumeCore(prepared, opts.resumeToken, binding)
      : `codex${daemonArg}${postureArg}${networkArg}${loginShellArg} -C ${shellQuote(binding.cwd)}${gitDirArg}${seatFolderArg}${queueStateDirArg}${modelArg}${effortArg}${binding.guidanceLaunchInstructions ? this.developerInstructionsArg(binding, binding.tmuxSession) : ""}`;

    const staged = await this.seatCommand(binding, cmd);
    if (opts.beforeNativeDispatch && !opts.beforeNativeDispatch()) return { ok: false, error: "Selected history changed during Codex launch preparation; no native command was sent.", recovery: "attention_required" };
    // The staged script execs Codex, as for Pi and the community harnesses, so Codex replaces the staging shell. Left as
    // its child, the pane's foreground reads as that shell, and delivery refuses to type into a seat it can't verify (#4731).
    const textResult = opts.beforeNativeDispatch
      ? await this.tmux.sendShellCommand(binding.tmuxSession, staged, () => { if (!opts.beforeNativeDispatch!()) throw new Error("Selected history changed before Codex input"); }, { execInScript: true })
      : await this.tmux.sendShellCommand(binding.tmuxSession, staged, undefined, { execInScript: true });
    if (!textResult.ok) {
      return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
    }
    prepared.commitRetainedAddDirs?.();

    await this.dismissSkippableCodexUpdatePrompt(binding.tmuxSession, updatePrompt);
    if (updatePrompt.failure) return { ...updatePrompt.failure, ...policyNotice };

    if (opts.resumeToken) {
      const verification = await this.verifyResumeLaunch(binding.tmuxSession, updatePrompt, { resumeToken: opts.resumeToken, ...this.ownHomeOpt(binding) });
      // A resume stopped at a startup gate (such as the hook review an older Codex can't skip) keeps the launch's notes.
      if (!verification.ok) return notices.length ? { ...verification, warnings: [...(verification.warnings ?? []), ...notices] } : verification;
      const composer = await this.tmux.prepareWindowsCodexComposer?.(binding.tmuxSession!);
      if (composer && !composer.ok) return { ok: false, error: composer.message, recovery: "attention_required", resumeToken: opts.resumeToken, resumeType: "codex_id", ...policyNotice };
      return { ok: true, resumeToken: opts.resumeToken, resumeType: "codex_id", appliedLaunch, ...policyNotice,
        ...(verification.resumedProcess ? { resumedProcess: verification.resumedProcess } : {}) };
    }

    const threadId = await this.captureFreshThreadId(binding, updatePrompt);
    const freshCaptureFailure = (updatePrompt as UpdatePromptAttempt).failure;
    if (freshCaptureFailure) return { ...freshCaptureFailure, ...policyNotice };
    if (threadId) {
      const composer = await this.tmux.prepareWindowsCodexComposer?.(binding.tmuxSession!);
      if (composer && !composer.ok) return { ok: false, error: composer.message, recovery: "attention_required", resumeToken: threadId, resumeType: "codex_id", ...policyNotice };
      return { ok: true, resumeToken: threadId, resumeType: "codex_id", appliedLaunch, ...policyNotice };
    }

    return { ok: true, appliedLaunch, ...policyNotice };
  }

  /** The command launchHarness would type to resume `resumeToken`, wrapped in the seat launch environment,
   *  for a caller that runs it itself (a respawned direct-native pane). Nothing is sent to the pane. */
  async buildResumeCommand(
    binding: NodeBinding,
    opts: { name: string; resumeToken: string; running?: RunningCodexLaunch; launchShell?: string; preview?: boolean },
  ): Promise<{ ok: true; command: string; core: string; appliedLaunch: AppliedLaunchObservation; omittedDefaultWritableRoots?: boolean; envelopeRootsEmpty?: boolean; warnings?: string[] } | { ok: false; error: string }> {
    if (binding.launchWrapper?.length && !this.seatLaunchEnvironment) {
      return { ok: false, error: "launch_wrapper support unavailable; no agent started." };
    }
    if (!binding.tmuxSession) return { ok: false, error: "No tmux session bound — cannot build a Codex resume command" };
    // Building a resume command (the in-place restart's) never installs the core plugin: the restart completes a waiting
    // upgrade once its old Codex has stopped (upgradeCorePluginForResume). A preview leaves the Codex config alone.
    const prepared = await this.prepareLaunch(binding, opts.name, opts.running, { corePlugin: "none", preview: opts.preview === true, mode: "resume" });
    if (!prepared.ok) return prepared;
    const core = this.resumeCore(prepared, opts.resumeToken, binding);
    let command: string;
    try {
      command = await this.seatCommand(binding, core, opts.launchShell);
    } catch (error) {
      // Only a branded refusal carries its (pre-sanitized) reason through; anything else may hold values read
      // from the pane or session, so it keeps the generic message.
      return { ok: false, error: error instanceof SeatLaunchRefusalError ? error.message : "launch_wrapper unavailable; no agent started." };
    }
    const resumeWarnings = this.codexRootAndVersionWarnings("resume", opts.resumeToken, binding, prepared);
    const notes = [...(prepared.appliedLaunch.reason?.startsWith("policy not verified:") ? [prepared.appliedLaunch.reason] : []), ...prepared.pluginNotes, ...resumeWarnings];
    if (prepared.commitRetainedAddDirs) {
      this.pendingRetainedAddDirs.set(command, prepared.commitRetainedAddDirs);
    }
    return {
      ok: true,
      command,
      core,
      appliedLaunch: prepared.appliedLaunch,
      ...(prepared.omittedDefaultWritableRoots ? { omittedDefaultWritableRoots: true } : {}),
      ...(prepared.envelopeRootsEmpty ? { envelopeRootsEmpty: true } : {}),
      ...(notes.length ? { warnings: notes } : {}),
    };
  }

  /** Type a command buildResumeCommand built into the pane's shell, then verify the resume as launchHarness
   *  does. Nothing is prepared again, so the command runs exactly as it was built and checked. */
  async sendResumeCommand(tmuxSession: string, command: string, resumeToken: string, nodeId?: string, home?: string): Promise<HarnessLaunchResult> {
    const textResult = await this.tmux.sendShellCommand(tmuxSession, command, undefined, { execInScript: true });
    if (!textResult.ok) {
      this.pendingRetainedAddDirs.delete(command);
      return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
    }
    this.resumeCommandDispatched(command);
    return this.verifyResumeInPane(tmuxSession, resumeToken, nodeId, home);
  }

  /** A command buildResumeCommand built was dispatched: typed by sendResumeCommand, or run by a caller itself (the
   *  direct-native respawn). What its build deferred until dispatch is committed now; a command never dispatched commits
   *  nothing. */
  resumeCommandDispatched(command: string): void {
    const commitRetained = this.pendingRetainedAddDirs.get(command);
    this.pendingRetainedAddDirs.delete(command);
    commitRetained?.();
  }

  /** launchHarness's resume verification for a resume the caller started itself: dismiss a skippable update
   *  prompt, then require a proven resumed conversation (never process-alive alone). The proof reads `home` when the
   *  caller read it from the running Codex, else the seat's own CODEX_HOME when `nodeId` names a seat that declares one,
   *  where its resumed Codex logs. */
  async verifyResumeInPane(tmuxSession: string, resumeToken: string, nodeId?: string, home?: string): Promise<HarnessLaunchResult> {
    const updatePrompt: UpdatePromptAttempt = { handled: false };
    await this.dismissSkippableCodexUpdatePrompt(tmuxSession, updatePrompt);
    if (updatePrompt.failure) return updatePrompt.failure;
    return this.verifyResumeLaunch(tmuxSession, updatePrompt, { resumeToken, ...(home ? { home } : this.ownHomeOpt({ nodeId })) });
  }

  /** The setter's check of a profile, in the config home this seat's launches use: its own CODEX_HOME, else the
   *  daemon's, resolved as launch resolves it. An absent file is reported, not refused: Codex loads a missing profile as
   *  an empty layer. A real load failure fails here as it does at launch. */
  async observeProfile(profile: string, cwd: string, nodeId: string): Promise<CodexProfileObservation> {
    const observedAt = new Date().toISOString();
    const home = this.homeFor({ nodeId });
    const own = this.ownHome({ nodeId });
    if (!home) {
      return { vantage: "unestablished", home: null, file: "unverified", load: "not_run", observedAt,
        detail: "Neither this seat's env: nor the daemon sets CODEX_HOME, so this seat's pane keeps its own; OpenRig didn't check the profile there. Each launch still runs the native profile check." };
    }
    const path = nodePath.join(home, `${profile}.config.toml`);
    // The hash is optional evidence, read without blocking; the native loader check below decides.
    const print = await this.profileFingerprint(path).catch((error: unknown): ProfileFingerprint => ({ state: "unreadable", reason: (error as Error).message }));
    const base = { vantage: "configured_codex_home" as const, home, file: print.state,
      ...(print.state === "present" ? { sha256: print.sha256 } : {}), observedAt };
    let probe: CodexProfileProbeResult;
    // Only a confirmed native load failure is refused; a check that couldn't run is reported, not refused.
    try { probe = await (own ? this.verifyProfilePreflight(profile, cwd, own) : this.verifyProfilePreflight(profile, cwd)); }
    catch (error) { return { ...base, load: "not_run", detail: `The native profile check couldn't run (${(error as Error).message}); each launch runs it again.` }; }
    if (!probe.ok) return { ...base, load: "failed", detail: `${probe.error}${probe.migrationHint ? `\n  Fix: ${probe.migrationHint}` : ""}` };
    const unread = print.state === "unreadable" ? ` Its bytes weren't read for a hash (${print.reason}).` : "";
    return { ...base, load: "ok", detail: print.state === "absent" ? `${path} is absent; Codex loads it as an empty layer, so base config applies.` : `${path} loads.${unread}` };
  }

  /** Launch flags shared by fresh, fork and resume, decided once per launch. With `running`, the probed and
   *  prepared parts come from the running Codex instead, and no Codex process is started to decide them. */
  private async prepareLaunch(binding: NodeBinding, name: string, running: RunningCodexLaunch | undefined,
    opts: { corePlugin: "install" | "upgrade" | "none"; preview?: boolean; mode: "fresh" | "resume" | "fork"; forkParentId?: string }): Promise<PreparedCodexLaunch | { ok: false; error: string }> {
    // The seat's own Codex home is ready before anything runs Codex there (OpenRig's own home must exist). One that couldn't
    // be made ready is said in the result; Codex then reports it, and the start isn't refused here.
    const homeNote = opts.preview ? undefined : this.prepareHome(this.ownHome(binding));
    // One policy for the preflight and the launch: an in-place restart checks the override it will carry.
    const codexPermissions = await this.seatPermissions(binding, running);
    const checkedBeforeCutover = running ? undefined : this.filesystemPreflight.get(binding);
    const decision = checkedBeforeCutover ?? await this.checkFilesystemPolicy(binding, codexPermissions);
    this.filesystemPreflight.delete(binding);
    if (decision && !decision.ok) return decision;
    // The config write and the plugin step run as one step under the config lock, so concurrent launches never interleave
    // them. Only a fresh start of a seat that selected openrig-core may install it; any other Codex start (a resume, an
    // unselected seat) only completes an upgrade waiting in that home, which a running seat there held (#3385).
    // A seat with its own CODEX_HOME gets OpenRig's managed config (hooks, feature flag) and plugin in that home.
    // A preview (a restart plan, a switch's precheck) leaves the Codex config alone; the launch it previews converges it.
    const home = this.homeFor(binding);
    const own = this.ownHome(binding);
    const warnings: string[] = homeNote ? [homeNote] : [];
    if (!opts.preview) await this.withConfigLock(async () => {
      const managed = await this.applyManagedConfig(home);
      warnings.push(...this.applyDeclaredToolHooks(binding, home, opts.mode));
      const selected = this.resolveCorePluginSelected;
      if (opts.corePlugin !== "none" && managed?.hooksEnabled && selected) {
        try {
          const upgradeOnly = opts.corePlugin === "upgrade" || !selected(binding.nodeId);
          const result = await this.ensureCodexCorePlugin(home, { exceptNodeId: binding.nodeId, upgradeOnly });
          // What the launch did to openrig-core in the Codex config, for the person: a change, a skip or a wait. An unselected
          // seat's or a resume's skip and an install already current with nothing written say nothing.
          const notice = result.outcome === "deferred" ? result.reason
            : upgradeOnly && result.outcome === "skipped" ? undefined
            : codexCorePluginNotice(result, this.resolveCodexConfigPath(home), own !== undefined);
          if (notice) warnings.push(notice);
          this.noteCorePluginStep(result, home, notice);
        } catch (err) { console.error(`[openrig] runtime setup warning: ${(err as Error).message}`); }
      }
    });
    const model = binding.model?.trim();
    const modelArg = model ? ` -m ${shellQuote(model)}` : "";
    const effort = binding.effort?.trim();
    const effortArg = effort ? ` -c ${shellQuote(`model_reasoning_effort="${effort}"`)}` : "";
    const profile = binding.codexConfigProfile?.trim();
    const profileArg = profile ? ` -p ${shellQuote(profile)}` : "";
    const checkedFork = opts.mode === "fork" && !running ? this.forkPolicyPreflight.get(binding) : undefined;
    this.forkPolicyPreflight.delete(binding);
    const useCheckedFork = Boolean(checkedFork && checkedFork.forkParentId === opts.forkParentId);
    const { filesystemPermissions, memberChoice, envelope, legacyMemberEnvelope, workspaceWriteEnvelope } =
      this.resolveWorkspaceWritePolicy(binding, codexPermissions);
    const codexVersionResult = useCheckedFork
      ? checkedFork!.codexVersionResult
      : await this.resolveLaunchCodexVersion(binding, home);
    const omitResumeAddDirs = codexResumeKeepsSavedRoots(codexVersionResult.value);
    // A seat's own approval, or the one a rebuild carries. Codex 0.149.0 and later refuse untrusted in any form, so the
    // launch says so here instead of stopping at Codex's argument check.
    const explicitApproval = memberChoice ? codexPermissions?.approval : envelope?.approvalPolicy;
    if (explicitApproval === "untrusted" && codexRetiredUntrusted(codexVersionResult.value)) {
      return { ok: false, error: codexUntrustedRetiredRefusal(codexVersionResult.value!.trim()) };
    }
    if (opts.mode === "fork" && !useCheckedFork) {
      const refusal = this.forkProfileRefusal(binding, codexPermissions, codexVersionResult);
      if (refusal) return { ok: false, error: refusal };
    }

    // #5016, Codex >= 0.178.0. Fork refuses sandbox_workspace_write overrides (unless read-only), so an envelope fork
    // selects only its sandbox and approval, and its warning names what the fork runs with instead. A resume treats an
    // envelope's empty writable_roots, stored as [] or left out, as its own none: the key is left out, so Codex restores
    // the conversation's saved roots; a nonempty list is kept and replaces them.
    const forkEnvelopePolicy = opts.mode === "fork" && omitResumeAddDirs && workspaceWriteEnvelope
      ? workspaceWriteEnvelope.sandboxPolicy as Extract<CodexPermissionEnvelope["sandboxPolicy"], { type: "workspace-write" }>
      : undefined;
    const resumeRoots = opts.mode === "resume" && omitResumeAddDirs && workspaceWriteEnvelope
      ? (workspaceWriteEnvelope.sandboxPolicy as Extract<CodexPermissionEnvelope["sandboxPolicy"], { type: "workspace-write" }>).writable_roots ?? []
      : undefined;
    const explicitResumeRoots = resumeRoots?.length ? [...resumeRoots] : undefined;
    const omittedDefaultWritableRoots = resumeRoots !== undefined && resumeRoots.length === 0;
    const envelopeRootsEmpty = opts.mode === "resume" && workspaceWriteEnvelope !== undefined
      && ((workspaceWriteEnvelope.sandboxPolicy as Extract<CodexPermissionEnvelope["sandboxPolicy"], { type: "workspace-write" }>).writable_roots?.length ?? 0) === 0;
    const envelopeArgs = (value: CodexPermissionEnvelope) => forkEnvelopePolicy
      ? ` -s ${value.sandboxPolicy.type} -a ${value.approvalPolicy}`
      : opts.mode === "resume" && omitResumeAddDirs ? codexResumeEnvelopeArgs(value) : codexEnvelopeArgs(value);
    const posture = memberChoice
      ? profileArg + (legacyMemberEnvelope ? envelopeArgs(legacyMemberEnvelope) : memberChoice.args)
      : envelope
        ? profileArg + envelopeArgs(envelope)
        : codexPostureArg(profileArg, process.env, binding.launchPosture);
    const unverifiedGuidance = binding.launchWrapper?.length ? "the launch wrapper can change the effective configuration"
      : profile && (memberChoice || envelope || posture === profileArg) ? `the launch selects Codex profile ${profile}`
      : undefined;
    const guidance = unverifiedGuidance ? undefined : binding.codexGuidance;
    if (binding.codexGuidance && unverifiedGuidance) binding.codexGuidance.configuration = { reason: unverifiedGuidance };
    const appliedLaunch: AppliedLaunchObservation = memberChoice?.observation ?? (envelope ? observeCodexEnvelope(envelope) : observeCodexSandbox(posture));
    if (decision && !decision.verified) appliedLaunch.reason = codexPolicyWarning(decision.reason);
    // The seat's envelope is not full access, so a policy's full_bypass extras don't follow it.
    // The person's conversation plugin stays out of this seat's process (fresh, fork and resume alike).
    // An in-place restart reads the same files: it keeps the running `-p` (a profile change is drift it refuses).
    const conversationPlugin = await this.conversationPluginOff(home, { cwd: binding.cwd, profile, launchWrapper: binding.launchWrapper }, codexVersionResult);
    warnings.push(...conversationPlugin.notes);
    // The floor and on-request name the person as the approvals reviewer, unless the seat's Codex config names one.
    const reviewerArg = this.approvalsReviewerArg(home, { cwd: binding.cwd, profile },
      explicitApproval ?? (!memberChoice && !envelope && codexNetworkDefaultApplies(appliedLaunch) ? "floor" : undefined));
    const postureArg = posture + operationalLaunchArg(this.runtime, memberChoice ? { ...binding, kernelAuthority: false, launchPosture: undefined } : binding)
      + conversationPlugin.arg + reviewerArg;

    const seatKey = binding.nodeId || name;
    let commitRetainedAddDirs: (() => void) | undefined;
    if (running) {
      // The running Codex already loaded its profile; drift in -p is the caller's to compare.
      // Its own --add-dirs, git dirs included, carry over as they ran; none are resolved again. They follow the
      // conversation id, as on every resume, so the resume proof reads the id even when a dir has a space.
      // When the running Codex had no `--add-dir` flags after a >= 0.178.0 resume, derive the seat's current policy
      // roots so repeated restarts and rollbacks to < 0.178.0 retain them; reuse retained roots only if discovery fails (#5016).
      let expectedAddDirs: string[];
      if (filesystemPermissions) {
        expectedAddDirs = [];
        if (!opts.preview) {
          commitRetainedAddDirs = () => { this.retainedExpectedAddDirs.delete(seatKey); };
        }
      } else if (running.addDirs.length > 0) {
        expectedAddDirs = running.addDirs;
        if (!opts.preview) {
          commitRetainedAddDirs = omitResumeAddDirs
            ? () => { this.retainedExpectedAddDirs.set(seatKey, { queue: [], git: [], seat: [], observed: expectedAddDirs }); }
            : () => { this.retainedExpectedAddDirs.delete(seatKey); };
        }
      } else if (omitResumeAddDirs || this.retainedExpectedAddDirs.has(seatKey)) {
        const policyDirs = await this.resolvePolicyAddDirs(
          binding, name, home, profile, profileArg, posture, appliedLaunch, memberChoice, envelope, !opts.preview, true,
        );
        const kept = this.retainedExpectedAddDirs.get(seatKey);
        const current = { queue: policyDirs.queueStateRoots, git: policyDirs.gitDirs,
          seat: policyDirs.seatFolder ? [policyDirs.seatFolder] : [], observed: [] as string[] };
        // A part whose discovery couldn't be read keeps its own last-known roots; a part that answered uses its current ones,
        // so a deliberate change there still takes effect. Kept roots with no recorded part (from a running Codex's own
        // flags) stay only where no answering part names them.
        const parts = policyDirs.discoveryFailed && kept ? {
          queue: policyDirs.unavailable.queue ? kept.queue : current.queue,
          git: policyDirs.unavailable.git ? kept.git : current.git,
          seat: policyDirs.unavailable.seat ? kept.seat : current.seat,
          observed: [] as string[],
        } : current;
        if (parts !== current && kept) {
          const named = new Set([...parts.queue, ...parts.git, ...parts.seat]);
          parts.observed = kept.observed.filter((root) => !named.has(root));
        }
        expectedAddDirs = [...new Set([...parts.queue, ...parts.git, ...parts.seat, ...parts.observed])];
        if (!opts.preview) {
          commitRetainedAddDirs = omitResumeAddDirs && expectedAddDirs.length > 0
            ? () => { this.retainedExpectedAddDirs.set(seatKey, parts); }
            : () => { this.retainedExpectedAddDirs.delete(seatKey); };
        }
      } else {
        expectedAddDirs = [];
      }
      const networkOverrideArg = !filesystemPermissions && running.networkOverride ? ` -c ${shellQuote(CODEX_NETWORK_DEFAULT_OVERRIDE)}` : "";
      // The relaunch's launch facts carry the running plain floor's network choice and this binary's version, as a fresh
      // launch's do (below).
      const runningFacts: AppliedLaunchObservation = { ...appliedLaunch,
        ...(!memberChoice && !envelope && codexNetworkDefaultApplies(appliedLaunch) ? { networkOverride: running.networkOverride } : {}),
        ...codexLaunchVersionFact(codexVersionResult) };
      return { ok: true, model, modelArg, effort, effortArg, profile, appliedLaunch: runningFacts, postureArg,
        queueStateDirArg: "",
        gitDirArg: (omitResumeAddDirs ? [] : expectedAddDirs).map((dir) => ` --add-dir ${shellQuote(dir)}`).join(""),
        seatFolderArg: "",
        omitResumeAddDirs,
        codexVersionResult,
        expectedAddDirs,
        ...(explicitResumeRoots !== undefined ? { explicitResumeRoots } : {}),
        ...(omittedDefaultWritableRoots ? { omittedDefaultWritableRoots: true } : {}),
        ...(envelopeRootsEmpty ? { envelopeRootsEmpty: true } : {}),
        keptNetworkArg: Boolean(networkOverrideArg),
        ...(commitRetainedAddDirs ? { commitRetainedAddDirs } : {}),
        daemonOptOut: running.daemonOptOut, daemonArg: running.daemonOptOut ? " --no-daemon" : "",
        networkArg: networkOverrideArg,
        loginShellArg: running.nonLoginShell ? codexNonLoginShellArg : "", warnings, pluginNotes: conversationPlugin.notes };
    }

    // OPR.0.3.4.7 — profile-LOAD probe before launch/resume. A legacy
    // [profiles.<name>] table or invalid TOML must fail BEFORE the opaque
    // `codex -p <profile> resume` failure. An absent .config.toml passes
    // (Codex default-layers it; advisor Option B).
    if (profile && !checkedBeforeCutover) {
      const loaded = await this.checkProfileLoad(binding);
      if (!loaded.ok) return loaded;
    }
    const { gitDirs, seatFolder, queueStateRoots, expectedAddDirs } = await this.resolvePolicyAddDirs(
      binding, name, home, profile, profileArg, posture, appliedLaunch, memberChoice, envelope, !opts.preview,
    );
    if (!opts.preview) {
      commitRetainedAddDirs = omitResumeAddDirs && (opts.mode === "resume" || opts.mode === "fork") && expectedAddDirs.length > 0
        ? () => { this.retainedExpectedAddDirs.set(seatKey, { queue: queueStateRoots, git: gitDirs, seat: seatFolder ? [seatFolder] : [], observed: [] }); }
        : () => { this.retainedExpectedAddDirs.delete(seatKey); };
    }
    const gitDirArg = gitDirs.map((dir) => ` --add-dir ${shellQuote(dir)}`).join("");
    const seatFolderArg = seatFolder ? ` --add-dir ${shellQuote(seatFolder)}` : "";
    const queueStateDirArg = queueStateRoots.map((root) => ` --add-dir ${shellQuote(root)}`).join("");
    // #69: one daemon-support decision for this launch, for the Codex the seat pane runs
    // (its cwd, the launch PATH), applied to fresh, fork and resume.
    const daemonSupport = this.detectDaemonSupport ? await (own ? this.detectDaemonSupport(binding.cwd, own) : this.detectDaemonSupport(binding.cwd)) : undefined;
    if (daemonSupport?.kind === "unknown") {
      return { ok: false, error: unknownDaemonSupportMessage(daemonSupport.detail) };
    }
    const daemonOptOut = daemonSupport?.kind === "supported";
    const daemonArg = daemonOptOut ? " --no-daemon" : "";
    // #275: on the plain floor, network access unless Codex reports an opt-out or policy. An envelope states its own.
    const decidedNetworkArg = memberChoice || envelope ? ""
      : await codexNetworkDefaultArg(this.readNetworkDefault, appliedLaunch, binding.cwd, name, guidance?.written ? guidance : undefined, own);
    // Codex >= 0.178.0 refuses that override on `codex fork` (#5016): it's left out, and the warning says so.
    const forkNetworkLeftOut = opts.mode === "fork" && omitResumeAddDirs && decidedNetworkArg !== "";
    const networkArg = forkNetworkLeftOut ? "" : decidedNetworkArg;
    const forkEnvelope = forkEnvelopePolicy
      ? { policy: forkEnvelopePolicy, configured: await this.configuredWorkspaceWrite(binding, own) }
      : undefined;
    if (!opts.preview) await readCodexGuidanceIfNeeded(guidance, { cwd: binding.cwd, codexHome: home, launchPath: this.launchPath });

    // The launch facts keep what a printed recovery command repeats: the probed daemon choice, the plain floor's network
    // decision, and the version that decides a resume's writable_roots form. No probe, no fact. A fork records the network
    // decision too: Codex refuses the override on fork, but the seat's choice stands for its later resumes.
    const networkDecided = !memberChoice && !envelope && this.readNetworkDefault !== undefined && codexNetworkDefaultApplies(appliedLaunch);
    const launchFacts: AppliedLaunchObservation = { ...appliedLaunch, ...(daemonSupport ? { daemonOptOut } : {}),
      ...(networkDecided ? { networkOverride: decidedNetworkArg !== "" } : {}), ...codexLaunchVersionFact(codexVersionResult) };
    return { ok: true, model, modelArg, effort, effortArg, profile, appliedLaunch: launchFacts, postureArg, queueStateDirArg, gitDirArg, seatFolderArg, omitResumeAddDirs,
      codexVersionResult, expectedAddDirs, ...(explicitResumeRoots !== undefined ? { explicitResumeRoots } : {}), ...(omittedDefaultWritableRoots ? { omittedDefaultWritableRoots: true } : {}),
      ...(envelopeRootsEmpty ? { envelopeRootsEmpty: true } : {}), keptNetworkArg: Boolean(networkArg), ...(commitRetainedAddDirs ? { commitRetainedAddDirs } : {}),
      ...(forkNetworkLeftOut ? { forkNetworkLeftOut } : {}), ...(forkEnvelope ? { forkEnvelope } : {}), daemonOptOut, daemonArg, networkArg,
      loginShellArg: this.codexLoginShell?.() ? "" : codexNonLoginShellArg, warnings, pluginNotes: conversationPlugin.notes };
  }

  /** What Codex's own configuration gives a `-s workspace-write` fork for the sandbox_workspace_write fields it can't
   *  override there, read by the same native configuration reader the plain floor's network choice uses (#5016). */
  private async configuredWorkspaceWrite(binding: NodeBinding, own: string | undefined):
    Promise<{ ok: true; values: CodexConfiguredWorkspaceWrite } | { ok: false; reason: string }> {
    if (binding.launchWrapper?.length) return { ok: false, reason: "the launch wrapper can change it" };
    if (!this.readNetworkDefault) return { ok: false, reason: "no Codex configuration reader is set up here" };
    try {
      const read = await (own ? this.readNetworkDefault(binding.cwd, own) : this.readNetworkDefault(binding.cwd));
      if (read.configuredWorkspaceWrite) return { ok: true, values: read.configuredWorkspaceWrite };
      return { ok: false, reason: read.apply ? "Codex's answer didn't show those values" : read.reason };
    } catch (error) {
      return { ok: false, reason: `the reader failed: ${(error as Error).message.split("\n")[0]}` };
    }
  }

  /** The selected Codex profile's settings and where they come from: its profile file, else (with no file) its
   *  [profiles.<name>] table in config.toml. Nothing below Codex 0.178.0, behind a launch wrapper (which can change the
   *  home), with no profile, or when it can't be read. */
  private forkProfileSource(binding: NodeBinding, version: CodexVersionProbeResult):
    { kind: "file" | "table"; path: string; profile: string; config: Record<string, unknown> } | undefined {
    const profile = binding.codexConfigProfile?.trim();
    if (!profile || binding.launchWrapper?.length || !codexResumeKeepsSavedRoots(version.value)) return undefined;
    const root = this.homeFor(binding) ?? nodePath.join(this.fs.homedir ?? os.homedir(), ".codex");
    const path = nodePath.join(root, `${profile}.config.toml`);
    const configPath = nodePath.join(root, "config.toml");
    try {
      if (this.fs.exists(path)) return { kind: "file", path, profile, config: parseToml(this.fs.readFile(path)) as Record<string, unknown> };
      if (this.fs.exists(configPath)) {
        const profiles = (parseToml(this.fs.readFile(configPath)) as Record<string, unknown>).profiles as Record<string, unknown> | undefined;
        const entry = profiles?.[profile];
        if (entry && typeof entry === "object") return { kind: "table", path: configPath, profile, config: entry as Record<string, unknown> };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  /** The sandbox arguments a fork with this profile is launched with, as the launch decides them. */
  private forkLaunchArgs(binding: NodeBinding, codexPermissions: CodexMemberPermissions | undefined, profile: string): string {
    const profileArg = ` -p ${shellQuote(profile)}`;
    const { memberChoice, envelope } = this.resolveWorkspaceWritePolicy(binding, codexPermissions);
    return memberChoice?.args ?? (envelope ? ` -s ${envelope.sandboxPolicy.type}` : codexPostureArg(profileArg, process.env, binding.launchPosture));
  }

  /** Codex's own refusal of a fork with this seat's Codex profile file, when it's readable and sets what Codex can't verify
   *  on a fork (codexForkProfileRefusal), on Codex 0.178.0 or later. A profile from a [profiles.<name>] table isn't refused:
   *  that Codex selects it the same way isn't verified, so the fork is sent, and one that doesn't start names the table
   *  (forkTableNotice). */
  private forkProfileRefusal(binding: NodeBinding, codexPermissions: CodexMemberPermissions | undefined, version: CodexVersionProbeResult): string | undefined {
    const source = this.forkProfileSource(binding, version);
    if (source?.kind !== "file") return undefined;
    return codexForkProfileRefusal({ codexVersion: version.value!, profile: source.profile, profileConfig: source.config,
      launchArgs: this.forkLaunchArgs(binding, codexPermissions, source.profile) });
  }

  /** A fork that started no conversation, with a profile from a [profiles.<name>] table that sets what Codex stops a fork
   *  on for a selected profile: the launch's warnings, plus a note naming that table as the likely cause. Codex's own line
   *  is quoted only when the pane shows it after this fork's own typed command (`typed`), so an earlier launch's refusal
   *  above it is never taken for this one's; otherwise the note says only that no conversation could be read. Without
   *  such a table, the launch's warnings as they are. */
  private async forkTableNotice(binding: NodeBinding, version: CodexVersionProbeResult, notices: string[], typed: string | undefined): Promise<{ warnings?: string[] }> {
    const source = this.forkProfileSource(binding, version);
    const plain = notices.length ? { warnings: notices } : {};
    if (source?.kind !== "table" || !binding.tmuxSession) return plain;
    let shown: string | undefined;
    if (typed) {
      try {
        const lines = (await this.tmux.capturePaneContent(binding.tmuxSession, 40, { joinWrappedLines: true }) ?? "").split("\n");
        let start = -1;
        for (let index = lines.length - 1; index >= 0 && start < 0; index--) if (lines[index]!.includes(typed)) start = index;
        if (start >= 0) shown = lines.slice(start + 1).map((line) => line.trim()).find((line) => CODEX_FORK_PROFILE_STOP.test(line));
      } catch {
        shown = undefined;
      }
    }
    const note = codexForkProfileTableNote({ codexVersion: version.value!, profile: source.profile, profileConfig: source.config,
      launchArgs: this.forkLaunchArgs(binding, binding.codexPermissions, source.profile), configPath: source.path, ...(shown ? { shown } : {}) });
    return note ? { warnings: [...notices, note] } : plain;
  }

  private resolveWorkspaceWritePolicy(
    binding: NodeBinding,
    codexPermissions: CodexMemberPermissions | undefined,
  ) {
    const filesystemPermissions = codexPermissions && "filesystem" in codexPermissions ? codexPermissions : undefined;
    // An authored filesystem policy always wins over a stale observed legacy envelope. Legacy rebuilds keep their carry behavior.
    const memberChoice = codexPermissions && (!binding.codexRebuildPermissions || filesystemPermissions) ? codexMemberLaunch(codexPermissions) : undefined;
    const envelope = memberChoice ? undefined : binding.codexRebuildPermissions;
    const legacyMemberEnvelope = !filesystemPermissions && codexPermissions && !("filesystem" in codexPermissions) && !envelope
      ? codexMemberEnvelope(codexPermissions)
      : undefined;
    const workspaceWriteEnvelope = (legacyMemberEnvelope ?? envelope)?.sandboxPolicy.type === "workspace-write"
      ? (legacyMemberEnvelope ?? envelope)
      : undefined;
    return { filesystemPermissions, memberChoice, envelope, legacyMemberEnvelope, workspaceWriteEnvelope };
  }

  private async resolvePolicyAddDirs(
    binding: NodeBinding,
    name: string,
    home: string | undefined,
    profile: string | undefined,
    profileArg: string,
    posture: string,
    appliedLaunch: AppliedLaunchObservation,
    memberChoice: ReturnType<typeof codexMemberLaunch> | undefined,
    envelope: CodexPermissionEnvelope | undefined,
    createDirs: boolean,
    catchDiscoveryErrors = false,
  ): Promise<{ gitDirs: string[]; seatFolder?: string; queueStateRoots: string[]; expectedAddDirs: string[]; discoveryFailed: boolean;
    unavailable: { queue: boolean; git: boolean; seat: boolean } }> {
    // Codex rejects writable --add-dir roots under a read-only sandbox. Only
    // suppress OpenRig's generated roots when later project layers cannot make it writable.
    // A seat envelope states its sandbox: read-only gets no generated roots; workspace-write keeps them.
    const suppressAutoAddDirs = memberChoice ? memberChoice.suppressAutoAddDirs
      : Boolean(!binding.codexRebuildPermissions && profile && posture === profileArg && this.profileRemainsReadOnly(profile, binding.cwd, home));
    // Issue #121: fresh, resume and fork get the same git metadata dirs, so a restored or forked seat can still commit.
    // A rebuild keeps the writable roots its observed envelope names instead.
    if (binding.codexRebuildPermissions || suppressAutoAddDirs) {
      return { gitDirs: [], seatFolder: undefined, queueStateRoots: [], expectedAddDirs: [], discoveryFailed: false,
        unavailable: { queue: false, git: false, seat: false } };
    }
    // A caller that keeps last-known roots (a relaunch of a running Codex) asks each part to say when it couldn't read its
    // roots, an empty or partial answer included, instead of answering with what it found (#5016). Others get the plain answer.
    const unavailable = { queue: false, git: false, seat: false };
    let gitDirs: string[] = [];
    try {
      gitDirs = catchDiscoveryErrors ? await this.resolveGitAddDirs(binding.cwd, { reportUnavailable: true }) : await this.resolveGitAddDirs(binding.cwd);
    } catch (error) {
      if (!catchDiscoveryErrors) throw error;
      unavailable.git = true;
    }
    let seatFolder: string | undefined;
    try {
      seatFolder = catchDiscoveryErrors ? this.prepareSeatFolder?.(name, true) : this.prepareSeatFolder?.(name);
    } catch (error) {
      if (!catchDiscoveryErrors) throw error;
      unavailable.seat = true;
    }
    const useTeamWorkspace = !memberChoice && !envelope && binding.teamPermissionDefault && !profile
      && appliedLaunch.state === "observed" && appliedLaunch.value === "workspace-write";
    const teamWorkspace = useTeamWorkspace ? codexTeamWorkspaceRoots(this.prepareTeamWorkspace, name, createDirs, catchDiscoveryErrors) : { roots: [], failed: false };
    if (teamWorkspace.failed) unavailable.queue = true;
    const queueState = teamWorkspace.roots.length > 0
      ? { roots: teamWorkspace.roots, failed: false }
      : this.prepareQueueStateRoots(name, createDirs);
    if (queueState.failed) unavailable.queue = true;
    const expectedAddDirs = [...queueState.roots, ...gitDirs, ...(seatFolder ? [seatFolder] : [])];
    return { gitDirs, seatFolder, queueStateRoots: queueState.roots, expectedAddDirs,
      discoveryFailed: unavailable.queue || unavailable.git || unavailable.seat, unavailable };
  }

  private resumeCore(prepared: PreparedCodexLaunch, resumeToken: string, binding: NodeBinding): string {
    const { profile, queueStateDirArg, gitDirArg, seatFolderArg, omitResumeAddDirs, model, postureArg, networkArg, loginShellArg, daemonOptOut, effort } = prepared;
    // The git dirs and the seat folder follow the conversation id, as on a fork, so the resume proof reads the id even
    // from a path with a space. -C names the seat's directory, as a fresh launch does: without it, a conversation recorded in
    // another directory makes Codex ask which one to use.
    // A resume whose startup queued the managed guidance carries it as developer instructions, as a fresh launch does.
    // Codex >= 0.178.0 restores each thread's saved workspace roots on resume and refuses `--add-dir` (#5016).
    const extraArgs = omitResumeAddDirs ? undefined : queueStateDirArg.trim() || undefined;
    const trailingRoots = omitResumeAddDirs ? "" : gitDirArg + seatFolderArg;
    return buildCodexResumeCore(resumeToken, profile, false, extraArgs, binding.launchPosture, model, `${postureArg}${networkArg}${loginShellArg}`, daemonOptOut, effort)
      + ` -C ${shellQuote(binding.cwd)}` + trailingRoots + (binding.guidanceLaunchInstructions && binding.tmuxSession ? this.developerInstructionsArg(binding, binding.tmuxSession) : "");
  }

  private async seatCommand(binding: NodeBinding, cmd: string, launchShell?: string): Promise<string> {
    return this.seatLaunchEnvironment
      ? await this.seatLaunchEnvironment.command(binding.tmuxSession!, cmd, { codexCwd: binding.cwd, nodeId: binding.nodeId, generation: binding.launchGeneration, runtime: this.runtime, ...(binding.accountHome !== undefined ? { accountHome: binding.accountHome } : {}), ...(binding.launchWrapper?.length ? { launchWrapper: binding.launchWrapper } : {}), ...(launchShell !== undefined ? { launchShell } : {}), ...this.ownHomeCommandOpt(binding) })
      : this.launchCommand(cmd, this.homeFor(binding));
  }

  private rootsHomeFor(binding: { nodeId?: string; accountHome?: string | null; codexPermissions?: NodeBinding["codexPermissions"] }): string | undefined {
    return this.homeFor(binding) ?? resolveCodexFilesystemHome(undefined, this.fs.homedir);
  }

  private async resolveSeatCodexVersion(
    seat: { cwd: string; nodeId?: string; accountHome?: string | null; codexPermissions?: NodeBinding["codexPermissions"]; launchWrapper?: readonly string[] },
    resolvedHome?: string,
  ): Promise<CodexVersionProbeResult> {
    if (this.detectCodexVersion) {
      try {
        return await this.detectCodexVersion({
          cwd: seat.cwd,
          codexHome: resolvedHome ?? this.homeFor(seat),
          launchWrapper: seat.launchWrapper,
          launchPath: this.launchPath,
        });
      } catch (error) {
        return { error: (error as Error).message.split("\n")[0] };
      }
    }
    if (!this.resolveManagedConfigSettings) return {};
    try {
      const value = (await this.resolveManagedConfigSettings())?.codexVersion;
      return value !== undefined ? { value } : {};
    } catch (error) {
      return { error: (error as Error).message.split("\n")[0] };
    }
  }

  /** The launch's version, from the guidance choice that just probed the same seat and binary when there is one (that
   *  choice runs right before a fresh launch or a restore's resume), else a probe of its own. Handed over once. */
  private async resolveLaunchCodexVersion(binding: NodeBinding, home: string | undefined): Promise<CodexVersionProbeResult> {
    const key = this.guidanceVersionKey(binding, home);
    const handed = binding.nodeId ? this.guidanceVersion.get(binding.nodeId) : undefined;
    if (binding.nodeId) this.guidanceVersion.delete(binding.nodeId);
    if (handed && handed.key === key && Date.now() - handed.at < GUIDANCE_VERSION_HANDOFF_MS) return handed.result;
    return this.resolveSeatCodexVersion(binding, home);
  }

  private guidanceVersionKey(binding: NodeBinding, home: string | undefined): string {
    return JSON.stringify([binding.cwd, home ?? "", binding.launchWrapper ?? []]);
  }

  /** What a resume or fork on this Codex can't keep, in plain words (#5016). On 0.178.0 or later: the folders it won't
   *  restore, a resume's permission arguments that replace the conversation's saved choice, and a fork's left-out
   *  overrides. Below that: an unknown version that kept --add-dir. A prerelease is named whenever the version decided. */
  private codexRootAndVersionWarnings(
    action: "resume" | "fork",
    threadId: string | undefined,
    binding: NodeBinding,
    prepared: PreparedCodexLaunch,
  ): string[] {
    const version = prepared.codexVersionResult.value;
    const decided = prepared.expectedAddDirs.length > 0 || Boolean(prepared.forkNetworkLeftOut || prepared.forkEnvelope)
      || (action === "fork" && prepared.keptNetworkArg);
    const prerelease = decided ? codexPrereleaseNote(action, version) : undefined;
    const notes: string[] = prerelease ? [prerelease] : [];
    if (prepared.omitResumeAddDirs) {
      const codexVersion = version ?? "0.178.0";
      const requested = codexRequestedPolicy(prepared.postureArg + prepared.networkArg);
      // Full access writes anywhere, so a folder left out of its workspace isn't one it can't write.
      const expectedRoots = requested.sandbox === "danger-full-access" ? [] : prepared.expectedAddDirs;
      if (action === "fork") {
        const roots = codexForkRootsWarning({ codexVersion, cwd: binding.cwd, expectedRoots });
        const envelope = prepared.forkEnvelope ? codexForkEnvelopeWarning({ codexVersion, ...prepared.forkEnvelope }) : undefined;
        return [...notes, ...(roots ? [roots] : []), ...(prepared.forkNetworkLeftOut ? [codexForkNetworkWarning(codexVersion)] : []),
          ...(envelope ? [envelope] : [])];
      }
      const saved: CodexThreadSavedRoots = binding.launchWrapper?.length
        ? { state: "unavailable", reason: "launch_wrapper may change the effective CODEX_HOME" }
        : inspectCodexThreadSavedRoots(threadId, this.rootsHomeFor(binding), binding.cwd);
      const roots = codexOmittedRootsWarning({ codexVersion, threadId, cwd: binding.cwd, expectedRoots,
        saved, ...(prepared.explicitResumeRoots ? { replacedBy: prepared.explicitResumeRoots } : {}) });
      const policy = threadId ? codexResumePolicyWarning({ codexVersion, threadId, saved, requested }) : undefined;
      return [...notes, ...(roots ? [roots] : []), ...(policy ? [policy] : [])];
    }
    if (!this.detectCodexVersion && !this.resolveManagedConfigSettings) return notes;
    const unknown = unknownCodexVersionAddDirWarning(action, prepared.codexVersionResult, {
      keptAddDirs: prepared.expectedAddDirs.length > 0,
      keptNetworkArg: action === "fork" && prepared.keptNetworkArg,
    });
    return unknown ? [...notes, unknown] : notes;
  }

  private prepareQueueStateRoots(sessionName: string, create = true): { roots: string[]; failed: boolean } {
    const sharedDocsRoot = process.env.OPENRIG_SHARED_DOCS_ROOT?.trim()
      || nodePath.join(this.fs.homedir ?? os.homedir(), ".openrig", "shared-docs");
    const root = codexQueueStateRoot(sessionName, sharedDocsRoot);
    if (!root) return { roots: [], failed: false };
    if (!create) return { roots: [root], failed: false };
    try {
      // Named profiles skip the team-default workspace preparation, but Codex still
      // needs its generated pod-state root to exist before it can use --add-dir.
      this.fs.mkdirp(root);
      return { roots: [root], failed: false };
    } catch (error) {
      console.warn(`[openrig] Codex pod state not added (${root}): ${error instanceof Error ? error.message : String(error)}`);
      return { roots: [], failed: true };
    }
  }

  /**
   * Return true only when visible config proves a read-only profile within Codex's default project root.
   * Unknown markers or unreadable layers retain the generated roots for native launch handling.
   */
  private profileRemainsReadOnly(profile: string, cwd: string, home: string | undefined = this.codexHome): boolean {
    const root = home ?? nodePath.join(this.fs.homedir ?? os.homedir(), ".codex");
    const path = nodePath.join(root, `${profile}.config.toml`);
    const userPath = nodePath.join(root, "config.toml");
    if (!this.fs.exists(path)) return false;
    try {
      const value = parseToml(this.fs.readFile(path));
      if (value.sandbox_mode !== "read-only" || value.default_permissions !== undefined || !nodePath.isAbsolute(cwd)) return false;
      // A custom marker set may change the project boundary; leave the prior
      // generated roots in place unless this default-marker scan proves it.
      if (value.project_root_markers !== undefined) return false;
      // Codex merges fixed system/user/legacy-managed layers before choosing
      // project markers. Any visible override or unreadable layer keeps roots.
      for (const fixedPath of [
        nodePath.join(this.codexSystemConfigDir, "config.toml"),
        userPath,
        nodePath.join(this.codexSystemConfigDir, "managed_config.toml"),
      ]) {
        if (!this.fs.exists(fixedPath)) continue;
        const fixed = parseToml(this.fs.readFile(fixedPath));
        if (fixed.default_permissions !== undefined || fixed.project_root_markers !== undefined) return false;
      }
      // Codex's default root is the nearest .git file or a .git directory
      // containing HEAD. When none exists, Codex uses cwd itself.
      let projectRoot = nodePath.normalize(cwd);
      for (let dir = projectRoot;;) {
        const marker = nodePath.join(dir, ".git");
        if (this.fs.exists(marker)) {
          if (!this.fs.statMode) return false;
          const kind = this.fs.statMode(marker) & fs.constants.S_IFMT;
          // statMode may expose permission bits alone; that cannot prove a file.
          if (kind !== fs.constants.S_IFREG && kind !== fs.constants.S_IFDIR) return false;
          if (kind === fs.constants.S_IFREG || this.fs.exists(nodePath.join(marker, "HEAD"))) { projectRoot = dir; break; }
        }
        const parent = nodePath.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      // Trust can exclude a closer project file, leaving a writable ancestor active.
      // Keep roots if any visible applicable ancestor could make the launch writable.
      for (let dir = nodePath.normalize(cwd);;) {
        const projectPath = nodePath.join(dir, ".codex", "config.toml");
        // At the home ancestor this is the user config, which loaded before the profile.
        if (projectPath !== userPath && this.fs.exists(projectPath)) {
          const project = parseToml(this.fs.readFile(projectPath));
          if (project.default_permissions !== undefined) return false;
          if (project.sandbox_mode !== undefined && project.sandbox_mode !== "read-only") return false;
        }
        if (dir === projectRoot) return true;
        dir = nodePath.dirname(dir);
      }
    } catch {
      // Preflight owns profile errors; unreadable user or project state keeps prior roots.
      return false;
    }
  }

  private async captureProbeScreen(target: string): Promise<string> {
    // Current readiness belongs to the rendered screen. Scrollback may retain
    // dismissed prompts, loading headers, or refusals from earlier attempts.
    if (this.tmux.capturePaneScreen) return await this.tmux.capturePaneScreen(target) ?? "";
    return await this.tmux.capturePaneContent(target, 40) ?? "";
  }

  async checkReady(binding: NodeBinding, options?: ReadinessOptions): Promise<ReadinessResult> {
    if (!binding.tmuxSession) {
      return { ready: false, reason: "No tmux session bound" };
    }
    const alive = await this.tmux.hasSession(binding.tmuxSession);
    if (!alive) {
      return { ready: false, reason: "tmux session not responsive" };
    }

    // In a poll's pass, this agent's listings come from the pass: shared with the other agents checked in it, and
    // still two distinct observations for each proof.
    const listProcesses = options?.observationPass ? options.observationPass.lister(this.listProcessesShared, this.listProcesses) : this.listProcesses;
    const paneCommand = await readNamedSessionCommand(this.tmux, binding.tmuxSession);
    const paneContent = await this.captureProbeScreen(binding.tmuxSession);
    let probe = assessNativeResumeProbe({
      runtime: "codex",
      paneCommand,
      paneContent,
    });

    if (probe.code === "returned_to_shell" || probe.code === "awaiting_runtime") {
      const process = await verifyCodexPaneProcess({ target: binding.tmuxSession, tmux: this.tmux as { getPanePid(target: string): Promise<number | null> },
        listProcesses: listProcesses as never });
      if (process) {
        const currentPaneCommand = await readNamedSessionCommand(this.tmux, binding.tmuxSession);
        const currentPaneContent = await this.captureProbeScreen(binding.tmuxSession);
        probe = assessNativeResumeProbe({ runtime: "codex", paneCommand: currentPaneCommand,
          paneContent: currentPaneContent, codexProcessVerified: true });
      }
    }

    if (probe.code === "returned_to_shell") {
      const isIdleShell = await verifyPaneIdleShell({
        target: binding.tmuxSession,
        tmux: this.tmux,
        listProcesses,
      });
      if (!isIdleShell) {
        return {
          ready: false,
          reason: "The pane shows a shell that is not a proven idle shell; a launch script may still be starting Codex.",
          code: "awaiting_runtime",
        };
      }
    }

    if (probe.status === "resumed") return { ready: true };
    if (probe.code === "hook_trust_gate" && this.ownHooksNeverApproved(this.homeFor(binding))) {
      return { ready: false, code: probe.code, reason: "Codex is waiting for hook review before the session can become interactive. "
        + `The hooks include OpenRig's own (${CODEX_CORE_PLUGIN_KEY}): this seat's Codex config enables the plugin but records no `
        + "approval for its hooks, as after an older install or after continuing without trusting. To approve them, do it once in "
        + `the seat's pane, through Codex's hook review (${tmuxAttachCommand(binding.tmuxSession)}); a later launch on the same `
        + "plugin version records that approval, and plugin updates after it renew it on their own." };
    }
    return { ready: false, reason: probe.detail, code: probe.code };
  }

  /** The user config enables openrig-core and no readable layer holds a choice for any of its hooks. Plugin setup grants
   *  OpenRig's own hooks there at daemon start and on a fresh launch (#17); a resumed seat's own home can still show this
   *  until then. Reported only: nothing is granted here. */
  private ownHooksNeverApproved(home: string | undefined): boolean {
    try {
      const layers = codexReadableConfigLayers(nodePath.dirname(this.resolveCodexConfigPath(home)), this.codexSystemConfigDir)
        .filter((layer) => this.fs.exists(layer.path)).map((layer) => ({ ...layer, content: this.fs.readFile(layer.path) }));
      const user = layers.find((layer) => layer.name === "user config")?.content ?? null;
      return userLayerEnablesCorePlugin(user) && !layers.some((layer) => holdsOwnHookChoice(parseToml(layer.content)));
    } catch { return false; } // An unreadable layer may hold a choice.
  }

  async captureForkIdentity(binding: NodeBinding, parentToken: string): Promise<{ resumeToken: string; resumeType: string } | null> {
    const target = binding.tmuxPane ?? binding.tmuxSession;
    if (!target || !this.tmux.getPanePid) return null;
    const input = { target, tmux: this.tmux, listProcesses: this.listProcesses, parentToken };
    const before = await observeCodexForkProcess(input);
    if (!before || lstartToMinTs(before.process.startedAt) === undefined) return null;
    // Gate PID logs by process start time, then re-observe the whole foreground
    // chain. Neither a reused PID nor a replacement pane proves this child.
    const child = (await this.readThreadIdForSeat(binding, before.process.pid, before.process.startedAt))?.trim();
    if (!child || child === parentToken) return null;
    const after = await observeCodexForkProcess(input);
    return after?.fingerprint === before.fingerprint ? { resumeToken: child, resumeType: "codex_id" } : null;
  }

  private async dismissSkippableCodexUpdatePrompt(
    tmuxSession: string, updatePrompt: UpdatePromptAttempt, attempts = 6,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const paneCommand = await this.tmux.getPaneCommand(tmuxSession);
      const paneContent = await this.captureProbeScreen(tmuxSession);
      const probe = assessNativeResumeProbe({ runtime: "codex", paneCommand, paneContent });
      updatePrompt.observed = { probe, paneContent };

      if (probe.code === "update_gate") {
        if (updatePrompt.handled || !isSkippableCodexUpdatePrompt(paneContent)) return false;
        const identity = await this.observeMenuProcess(tmuxSession, paneCommand);
        if (!identity) return false;
        // The npm launcher may be foreground Node with a native Codex child.
        // Recheck identity and CURRENT screen after sampling, never scrollback.
        const currentCommand = await this.tmux.getPaneCommand(tmuxSession);
        if (await this.observeMenuProcess(tmuxSession, currentCommand) !== identity) {
          updatePrompt.handled = true;
          return false;
        }
        const currentScreen = await this.tmux.capturePaneScreen?.(tmuxSession);
        const currentProbe = currentScreen ? assessNativeResumeProbe({ runtime: "codex", paneCommand: currentCommand, paneContent: currentScreen }) : null;
        if (currentScreen && currentProbe) updatePrompt.observed = { probe: currentProbe, paneContent: currentScreen };
        if (!currentScreen || !isSkippableCodexUpdatePrompt(currentScreen) || currentProbe?.code !== "update_gate") {
          updatePrompt.handled = true;
          return false;
        }

        // Codex 0.155.1 ignores Paste; Key3 selects AND submits DontRemind
        // (including its version-cache write). An Enter would hit the next
        // screen. Consume the attempt before sending, even if delivery fails.
        updatePrompt.handled = true;
        const result = await this.tmux.sendKeys(tmuxSession, ["3"]);
        updatePrompt.skipKey = result.ok ? "sent" : "failed";
        // The screen just recorded preceded this input; a later capture on this launch replaces it.
        if (updatePrompt.observed) updatePrompt.observed.beforeInput = true;
        if (!result.ok) {
          updatePrompt.failure = {
            gate: "update_gate", gateChoice: true, verifierInput: "update_skip_key_failed", screenBeforeInput: true,
            ok: false, recovery: "attention_required",
            error: `Could not send the update prompt's skip key (3): ${result.message}; its effect is unknown. Inspect the session before retrying.`,
            evidence: (currentScreen ?? paneContent).split("\n").slice(-12).join("\n"),
          };
          return false;
        }
        await this.sleep(500);
        continue; // Observe transition; never send a second choice on this launch.
      }

      // Readiness or another native decision closes update automation. A later
      // stale capture must not reopen it. Trust/auth decisions remain in-pane.
      if (probe.status === "resumed" || probe.status === "attention_required"
        || probe.code === "trust_gate" || probe.code === "hook_trust_gate") {
        updatePrompt.handled = true;
        return probe.status === "resumed";
      }
      if (attempt < attempts - 1) await this.sleep(200);
    }
    return false;
  }

  private async observeMenuProcess(target: string, paneCommand: string | null): Promise<string | null> {
    // tmux may name the shell wrapper; native ancestry and foreground group decide identity.
    if (!paneCommand) return null;
    const observation = await observeCodexPaneProcess({ target, tmux: this.tmux, listProcesses: this.listProcesses });
    return observation ? JSON.stringify([paneCommand, observation.fingerprint]) : null;
  }

  ensureManagedBootstrap(binding: { cwd?: string | null; nodeId?: string }): void {
    this.provisionWorkspaceTrust(binding.cwd ?? null, this.homeFor(binding));
  }

  /** A folder reads as present unless the filesystem can say it isn't (insideMissingFolder). */
  private readonly folderPresent = (path: string): boolean => this.fs.folderPresent?.(path) ?? true;

  /** Copy one selected resource, preserving source modes and recording owned seat-skill files after writing. */
  private projectEntry(entry: ProjectionEntry, binding: NodeBinding, warnings: string[], guidanceFiles: ManagedBlockMergeFsOps): boolean {
    const { cwd, seatSkillsRoot, seatSkillsRefused } = binding;
    if (entry.category === "runtime_resource" && this.applyRuntimeResource(entry, this.homeFor(binding))) {
      return true;
    }

    if (entry.category === "guidance" && entry.mergeStrategy === "managed_block") {
      const content = this.fs.readFile(entry.absolutePath);
      return this.placeGuidance(guidanceFiles, binding, entry.effectiveId, content, warnings, entry.absolutePath);
    }

    // HG-1.3 plugin runtime applicability filter (per DESIGN.md §5.1):
    // - explicit pluginType="claude" → skip Codex projection
    // - pluginType="auto" (or unset) + no .codex-plugin/ manifest dir → skip
    // - explicit pluginType="codex" → project regardless of manifest presence
    if (entry.category === "plugin" && !this.pluginAppliesToCodex(entry)) {
      return false;
    }

    const targetDir = this.resolveTargetDir(entry, cwd, seatSkillsRoot);
    if (!targetDir) return true;
    // OPR.0.7.0.13: never write through a link out of the seat's storage.
    // A refused seat storage refuses every skill meant for it, named; otherwise each destination is checked.
    const refusal = seatSkillsRoot && entry.category === "skill"
      ? seatSkillsRefused ?? seatSkillWriteRefusal(seatSkillsRoot, nodePath.join(targetDir, "SKILL.md")) : undefined;
    if (refusal) { warnings.push(`${entry.effectiveId}: ${refusal}`); return false; }
    const readBytes = this.fs.readBytes?.bind(this.fs), copyFile = this.fs.copyFile?.bind(this.fs);
    if (!readBytes || !copyFile) throw new Error("Resource projection needs byte-preserving filesystem read and copy operations");
    // OPR.0.7.0.13: destinations refused below (a link on the way); an entry with any is reported incomplete, not projected.
    const notProjected: string[] = [];
    // OPR.0.7.0.13: a skill written to the seat's own storage is recorded, so cleanup and restore know it as OpenRig's.
    const record = seatSkillsRoot && entry.category === "skill"
      ? (dest: string, src: string, content: Buffer) => recordSeatSkillWrite(seatSkillsRoot, dest, src, content)
      : () => {};

    if (insideMissingFolder(targetDir, cwd, this.folderPresent)) {
      warnings.push(`${entry.effectiveId}: not written, because ${cwd} doesn't exist on this machine`);
      return false;
    }
    this.fs.mkdirp(targetDir);
    let isDir = false;
    if (this.fs.listFiles) {
      try {
        isDir = this.fs.listFiles(entry.absolutePath).length > 0;
      } catch {
        // File-shaped sources make the production listFiles (recursive
        // fs.readdirSync walk) throw ENOTDIR — treat the entry as file-shaped.
        isDir = false;
      }
    }

    const createdFiles: string[] = [];
    try {
      if (isDir && this.fs.listFiles) {
        let skippedPluginSkills = 0;
        for (const file of this.fs.listFiles(entry.absolutePath)) {
          if (isGitMetadataPath(file)) continue;
          // OPR.0.7.0.13: a seat with its own storage gets a selected plugin's bundled skills there, through its loadout, so
          // the project's copy of the plugin leaves its skills out; its manifest, hooks and settings are copied as before.
          if (seatSkillsRoot && entry.category === "plugin" && file.split(/[\\/]/)[0] === "skills") { skippedPluginSkills++; continue; }
          const src = nodePath.join(entry.absolutePath, file);
          const dest = nodePath.join(targetDir, file);
          // OPR.0.7.0.13: each destination in a seat's storage is checked before it's recorded, written or re-moded, so a
          // helper folder or file found to be a link is not written through (the identical-content, mode-only branch included).
          const refusedDest = seatSkillsRoot && entry.category === "skill" ? seatSkillWriteRefusal(seatSkillsRoot, dest) : undefined;
          if (refusedDest) { warnings.push(`${entry.effectiveId}: ${refusedDest}`); notProjected.push(dest); continue; }
          const content = readBytes(src);
          // Reconcile mode even when the content write is skipped: a byte-identical dest
          // projected earlier may still carry the wrong (default) mode.
          if (this.fs.exists(dest) && hashContent(content) === hashContent(readBytes(dest))) {
            this.preserveMode(src, dest);
            record(dest, src, content);
            continue;
          }
          const existed = this.fs.exists(dest);
          this.fs.mkdirp(nodePath.dirname(dest));
          copyFile(src, dest);
          if (!existed) createdFiles.push(dest);
          this.preserveMode(src, dest);
          record(dest, src, content);
        }
        const pluginLoss = seatSkillsRefused ? seatPluginSkillsLossNote(entry.effectiveId, skippedPluginSkills, seatSkillsRefused) : undefined;
        if (pluginLoss) warnings.push(pluginLoss);
      } else {
        const destFile = nodePath.join(targetDir, entry.fileName ?? nodePath.basename(entry.absolutePath));
        const refusedFile = seatSkillsRoot && entry.category === "skill" ? seatSkillWriteRefusal(seatSkillsRoot, destFile) : undefined;
        if (refusedFile) { warnings.push(`${entry.effectiveId}: ${refusedFile}`); return false; }
        const content = readBytes(entry.absolutePath);
        if (this.fs.exists(destFile) && hashContent(content) === hashContent(readBytes(destFile))) {
          this.preserveMode(entry.absolutePath, destFile);
          record(destFile, entry.absolutePath, content);
          return true;
        }
        const existed = this.fs.exists(destFile);
        copyFile(entry.absolutePath, destFile);
        if (!existed) createdFiles.push(destFile);
        this.preserveMode(entry.absolutePath, destFile);
        record(destFile, entry.absolutePath, content);
      }
    } finally {
      if (entry.category === "plugin") warnings.push(...excludeNewGeneratedFiles(cwd, createdFiles));
    }
    const complete = seatProjectionComplete(entry.effectiveId, notProjected, warnings);
    // A skill whose resource says `on_restore: follow_source` is recorded as following its source, so a restore that
    // keeps the conversation brings it up to date (and removes it once no longer selected); any other is unmarked.
    if (complete && seatSkillsRoot && entry.category === "skill") {
      recordSeatSkillFollowing(seatSkillsRoot, entry.effectiveId, entry.onRestore === "follow_source" ? entry.absolutePath : undefined);
    }
    return complete;
  }

  /**
   * Reapply the source file's permission bits to the projected dest. Plain
   * readFile+writeFile (writeFileSync) creates the dest with the process default
   * mode, dropping executable bits on nested plugin helpers (e.g. the
   * claude-compaction-restore/scripts/*.mjs 0755 hooks). No-op when the fs adapter
   * does not expose mode primitives (keeps existing mock-fs callers unaffected).
   */
  private preserveMode(src: string, dest: string): void {
    if (!this.fs.statMode || !this.fs.chmod) return;
    const srcMode = this.fs.statMode(src) & 0o777;
    if ((this.fs.statMode(dest) & 0o777) !== srcMode) this.fs.chmod(dest, srcMode);
  }

  private pluginAppliesToCodex(entry: ProjectionEntry): boolean {
    const explicit = entry.pluginType ?? "auto";
    if (explicit === "codex") return true;
    if (explicit === "claude") return false;
    // auto: detect via .codex-plugin/plugin.json presence in the source tree
    return this.fs.exists(nodePath.join(entry.absolutePath, ".codex-plugin", "plugin.json"));
  }

  private resolveTargetDir(entry: ProjectionEntry, cwd: string, seatSkillsRoot?: string): string | null {
    switch (entry.category) {
      case "skill": return resourceDirectoryPath(seatSkillsRoot ?? nodePath.join(cwd, ".agents", "skills"), entry.effectiveId);
      case "guidance": return null; // handled via merge
      case "subagent": return nodePath.join(cwd, ".agents"); // .agents/{id}.yaml per preserved contract
      case "plugin": return resourceDirectoryPath(nodePath.join(cwd, ".codex", "plugins"), entry.effectiveId);
      case "runtime_resource": return resourceDirectoryPath(nodePath.join(cwd, ".agents", "extensions"), entry.effectiveId);
      default: return null;
    }
  }

  private applyRuntimeResource(entry: ProjectionEntry, home?: string): boolean {
    if (entry.resourceType !== "codex_config_fragment") {
      return false;
    }

    const configPath = this.resolveCodexConfigPath(home);
    this.fs.mkdirp(nodePath.dirname(configPath));

    const existing = this.fs.exists(configPath) ? this.fs.readFile(configPath) : "";
    const fragment = this.fs.readFile(entry.absolutePath);
    // Before anything is dropped: a fragment that is invalid on its own must
    // fail loudly, never be "resolved" by the collision filter deleting it.
    assertFragmentParsesStandalone(fragment, entry.absolutePath, entry.effectiveId);
    // Ordered after the parse: an unparseable fragment gets the TOML error that
    // names its line and column, not a root-scope complaint about wreckage.
    assertFragmentOpensWithTable(fragment, entry.absolutePath, entry.effectiveId);
    const rendered = upsertManagedCodexConfigFragment(existing, entry.effectiveId, fragment);
    assertRendersAsLoadableToml(rendered, configPath, entry.effectiveId);
    if (!changesOnlyFragmentTables(existing, rendered, entry.effectiveId, fragment)) {
      throw new Error(`Codex config projection '${entry.effectiveId}' would change more than its own tables in ${configPath}; left unchanged.`);
    }
    this.writeCodexConfig(configPath, rendered);
    return true;
  }

  /**
   * Merge a managed block into the target guidance file. Returns `true` when
   * the merge happened, `false` when intentionally skipped (rig-role). Callers
   * propagate the skip signal so ProjectionResult and StartupDeliveryResult
   * report honest counts.
   */
  /** #875: a block goes in with the launch's developer instructions when this fresh launch chose them (guidanceFileFor),
   *  else into the repository AGENTS.md as before. A seat's role is skipped either way, and the seat-skills line keeps its
   *  AGENTS.md merge: the person's yes was for that file. */
  private placeGuidance(files: ManagedBlockMergeFsOps, binding: NodeBinding, blockId: string, content: string, warnings: string[], sourcePath?: string): boolean {
    const cwd = binding.cwd;
    const targetPath = nodePath.join(cwd, "AGENTS.md");
    const queued = binding.guidanceLaunchInstructions && binding.tmuxSession ? this.launchInstructions.get(binding.tmuxSession) : undefined;
    if (!queued || blockId === SEAT_SKILLS_BOOTSTRAP_BLOCK_ID || isPerSeatRoleGuidance(blockId, sourcePath)) {
      // A seat folder this machine doesn't have isn't recreated to hold it (insideMissingFolder). Guidance queued for the
      // launch below still goes with it.
      if (insideMissingFolder(targetPath, cwd, this.folderPresent)) {
        warnings.push(`${blockId}: not written, because ${cwd} doesn't exist on this machine`);
        return false;
      }
      return this.mergeGuidance(files, targetPath, blockId, content, warnings, sourcePath);
    }
    if (blockId === "openrig-start.md") queued.delete("using-openrig.md");
    queued.set(blockId, { content, targetPath });
    // #2456: a block an earlier handover or resume left in AGENTS.md is refreshed by the same rule (the launch text asks
    // Codex to follow AGENTS.md where the two differ); nothing new is written there. Whether the launch still carries it
    // is decided when the launch argument is built, after all of the startup's refreshes (#4247).
    writeManagedGuidanceBlock(files, targetPath, blockId, content, { records: this.managedBlockRecords, onlyIfPresent: true, sourcePath, warnings });
    return true;
  }

  /** Whether Codex reads `blockId` in the seat's AGENTS.md whole and as `content`: every copy matches it, no marker lost its
   *  pair, no AGENTS.override.md takes the file's place, and the block ends within Codex's default 32 KiB project-document
   *  budget, counted from the nearest `.git` folder up the tree (the seat's folder alone without one). A launch wrapper, a
   *  folder Codex isn't established to trust (codexTrustsProject: Codex reads no project document in an untrusted one), a
   *  config layer setting `project_doc_max_bytes`, `project_root_markers` or `project_doc_fallback_filenames`, or anything
   *  unreadable answers no, so the launch carries the block. */
  private codexReadsCurrentBlock(binding: NodeBinding, targetPath: string, blockId: string, content: string): boolean {
    // A launch wrapper runs after OpenRig's environment and can change the Codex home (`env CODEX_HOME=…`), so the config
    // OpenRig reads here may not be the one the launched Codex reads.
    if (binding.launchWrapper?.length) return false;
    try {
      const cwd = nodePath.dirname(targetPath);
      if (!this.codexTrustsProject(this.configSeat(binding), cwd)) return false;
      if (!this.fs.exists(targetPath) || this.fs.exists(nodePath.join(cwd, "AGENTS.override.md"))) return false;
      const text = this.fs.readFile(targetPath);
      const found = findManagedBlocks(text, blockId);
      if (found.unpaired > 0 || found.blocks.length === 0 || !found.blocks.every((block) => managedBlockBodyMatches(block.body, content))) return false;
      if (CODEX_PROJECT_DOC_KEYS.some((key) => this.configLayerSetting(binding, key))) return false;
      let used = Buffer.byteLength(text.slice(0, found.blocks.at(-1)!.end));
      const above: string[] = [];
      for (let dir = cwd; !this.fs.exists(nodePath.join(dir, ".git"));) {
        const parent = nodePath.dirname(dir);
        if (parent === dir) { above.length = 0; break; }
        dir = parent;
        above.push(dir);
      }
      for (const dir of above) {
        const doc = [nodePath.join(dir, "AGENTS.override.md"), nodePath.join(dir, "AGENTS.md")].find((path) => this.fs.exists(path));
        if (doc) used += Buffer.byteLength(this.fs.readFile(doc));
      }
      return used <= CODEX_PROJECT_DOC_MAX_BYTES;
    } catch {
      return false;
    }
  }

  /** The `-c developer_instructions` argument for a fresh launch, from the blocks its startup queued (#875). The value is a
   *  TOML basic string (JSON's escapes, with DEL escaped too). Codex can give developer instructions more weight than AGENTS.md,
   *  so the text asks it to keep the person's AGENTS.md guidance first. #4247: a block AGENTS.md holds as its source reads,
   *  where Codex reads all of it, reaches Codex from that file, so the launch doesn't carry a second copy (as the resume's
   *  launch carries only absent blocks). This is checked here, against the file every refresh of the startup left. */
  private developerInstructionsArg(binding: NodeBinding, tmuxSession: string): string {
    const queued = this.launchInstructions.get(tmuxSession);
    this.launchInstructions.delete(tmuxSession);
    const blocks = [...queued ?? []].filter(([id, { content, targetPath }]) => !this.codexReadsCurrentBlock(binding, targetPath, id, content));
    if (blocks.length === 0) return "";
    this.sentLaunchGuidance.set(tmuxSession, blocks.map(([id]) => id));
    const text = [LAUNCH_INSTRUCTIONS_PREAMBLE, ...blocks.map(([id, { content }]) => managedBlockText(id, content))].join("\n\n");
    return ` -c ${shellQuote(`developer_instructions=${JSON.stringify(text).replace(/\u007f/g, "\\u007F")}`)}`;
  }

  launchGuidanceSent(tmuxSession: string): string[] | undefined {
    const sent = this.sentLaunchGuidance.get(tmuxSession);
    this.sentLaunchGuidance.delete(tmuxSession);
    return sent;
  }

  /** #875: whether a fresh launch can carry this seat's managed guidance as developer instructions instead of writing the
   *  repository AGENTS.md: Codex 0.164.0 or later (where `developer_instructions` is a declared key), and no visible config
   *  layer sets one, since the launch value would replace it. Anything else, or anything unreadable, keeps AGENTS.md. */
  guidanceFileFor(binding: NodeBinding, opts?: { resuming?: boolean; resumingConversation?: boolean }): GuidanceChoice | Promise<GuidanceChoice> {
    // A fork (untested with developer instructions) and a startup continuation (it launches nothing) keep the repository
    // path, answered at once. A resume of the seat's own conversation (a restore, `rig up --existing`) chooses as a fresh
    // launch does, so its guidance stays out of the repository AGENTS.md too.
    if (!binding.tmuxSession || (opts?.resuming && !opts.resumingConversation)) return { file: null };
    return this.freshGuidanceChoice(binding);
  }

  private async freshGuidanceChoice(binding: NodeBinding): Promise<GuidanceChoice> {
    const home = this.homeFor(binding);
    const result = await this.resolveSeatCodexVersion(binding, home);
    // The launch that follows this choice reads the same seat's binary: it reuses this probe once (#5016).
    if (binding.nodeId) this.guidanceVersion.set(binding.nodeId, { key: this.guidanceVersionKey(binding, home), at: Date.now(), result });
    const version = result.value;
    if (!version || !codexAcceptsDeveloperInstructions(version)) return { file: null };
    const configured = this.configuredDeveloperInstructions(binding);
    if (configured) return { file: null, note: `codex: ${configured}, so this seat's managed guidance stays in its repository AGENTS.md` };
    return { file: null, launchInstructions: true };
  }

  /** The first visible Codex config layer that sets `developer_instructions` (at any depth, profiles included) or can't be
   *  read, as `profileRemainsReadOnly` reads the same layers. Null when none does. */
  private configuredDeveloperInstructions(binding: NodeBinding): string | null {
    return this.configLayerSetting(binding, "developer_instructions");
  }

  /** The first visible Codex config layer that sets `key` or can't be read, by the layers `configuredDeveloperInstructions` reads. */
  /** The config files Codex merges for this seat: the system file, the home file and the selected profile's (named as
   *  prepareLaunch selects it, trimmed), the managed file, and each `.codex/config.toml` from the seat's folder up. Without
   *  `projectLayers`, only the files Codex reads before it decides whether the project is trusted (its config loader adds the
   *  project's own layers after that decision, and disables them for a project it doesn't trust). */
  private codexConfigLayers(seat: CodexConfigSeat, projectLayers = true): string[] {
    const layers = [
      nodePath.join(this.codexSystemConfigDir, "config.toml"),
      nodePath.join(seat.home, "config.toml"),
      ...(seat.profile ? [nodePath.join(seat.home, `${seat.profile}.config.toml`)] : []),
      nodePath.join(this.codexSystemConfigDir, "managed_config.toml"),
    ];
    for (let dir = nodePath.normalize(seat.cwd); projectLayers;) {
      layers.push(nodePath.join(dir, ".codex", "config.toml"));
      const parent = nodePath.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return [...new Set(layers)];
  }

  /** The Codex home (else ~/.codex), folder and profile a seat's launch reads its config files for. */
  private configSeat(binding: NodeBinding): CodexConfigSeat {
    return { home: this.homeFor(binding) ?? nodePath.join(this.fs.homedir ?? os.homedir(), ".codex"), cwd: binding.cwd,
      profile: binding.codexConfigProfile?.trim() || undefined };
  }

  /** Whether Codex will treat the seat's folder as a trusted project, and so load its AGENTS.md at all: Codex skips project
   *  documents for an untrusted one (0.164.0 agents_md.rs). Codex takes the first `projects` entry for the folder's real path,
   *  then for the path as given (project_trust.rs). OpenRig writes a trusted table for both (provisionWorkspaceTrust) but keeps an
   *  inline or dotted entry as the person wrote it. Only an entry that every config file holding it marks "trusted" answers yes;
   *  untrusted, no trust level, no entry, or a file that can't be read as TOML answers no, so the launch carries the block.
   *  On WSL, Codex first lowers a mounted-drive real path (/mnt/<letter>/...) to lower case (path-utils normalize_for_wsl);
   *  OpenRig can't tell whether Codex counts itself on WSL, so for such a path both lookups must land on a trusted entry.
   *  Only the files Codex reads before its trust decision can establish it: a project's own .codex/config.toml can't. Once they
   *  do, Codex enables those project files, and an entry there overrides theirs, so the same lookup over every file must agree. */
  private codexTrustsProject(seat: CodexConfigSeat, cwd: string): boolean {
    const given = nodePath.resolve(cwd);
    let real = given;
    try { real = fs.realpathSync.native(cwd); } catch { /* the path as given is the only key */ }
    const wslDrive = /^\/mnt\/[a-z](?:\/|$)/i.test(real);
    return [false, true].every((projectLayers) => {
      let parsed: unknown[];
      try {
        parsed = this.codexConfigLayers(seat, projectLayers).filter((path) => this.fs.exists(path)).map((path) => parseToml(this.fs.readFile(path)));
      } catch {
        return false;
      }
      const trusted = (keys: string[]): boolean => {
        for (const key of new Set(keys)) {
          const entries = parsed.map((layer) => projectEntry(layer, key)).filter((entry) => entry !== undefined);
          if (entries.length > 0) return entries.every((entry) => entry !== null && typeof entry === "object" && (entry as { trust_level?: unknown }).trust_level === "trusted");
        }
        return false;
      };
      return trusted([real, given]) && (!wslDrive || trusted([real.replace(/[A-Z]/g, (c) => c.toLowerCase()), given]));
    });
  }

  private configLayerSetting(binding: NodeBinding, key: string): string | null {
    for (const path of this.codexConfigLayers(this.configSeat(binding))) {
      if (!this.fs.exists(path)) continue;
      let value: unknown;
      try { value = parseToml(this.fs.readFile(path)); } catch { return `${path} can't be read as TOML`; }
      if (holdsKey(value, key)) return `${path} sets ${key}`;
    }
    return null;
  }

  private mergeGuidance(files: ManagedBlockMergeFsOps, targetPath: string, blockId: string, content: string, warnings: string[], sourcePath?: string): boolean {
    // Mirrors Claude Code adapter: the `rig-role` managed block collides across
    // pod-mates because the regenerator pairs (target-file × spec) without
    // seat correlation. Per-seat role content is delivered through `send_text`
    // startup instead. Refuse the merge loudly; silent skip would mask the
    // collision. See ADR-0006.
    if (isPerSeatRoleGuidance(blockId, sourcePath)) {
      console.log(
        `[openrig] skip: effectiveId is ${blockId}, a seat's own role; per-seat delivery via send_text path required (target=${targetPath})`
      );
      const warning = perSeatRoleSkipWarning(blockId, targetPath);
      if (warning) warnings.push(warning);
      return false;
    }
    // #2456: a block a person edited since OpenRig wrote it is kept and named, not counted as merged.
    return writeManagedGuidanceBlock(files, targetPath, blockId, content, {
      records: this.managedBlockRecords, sourcePath, warnings,
      replaceBlockIds: blockId === "openrig-start.md" ? ["using-openrig.md"] : [],
    });
  }

  private detectDeliveryHint(path: string, content: string, orientation?: string): "guidance_merge" | "skill_install" | "send_text" {
    return resolveConcreteHint(path, content, orientation);
  }

  private provisionWorkspaceTrust(cwd: string | null, home?: string): void {
    if (!cwd) return;
    const configPath = this.resolveCodexConfigPath(home);
    this.fs.mkdirp(nodePath.dirname(configPath));

    let content = "";
    try {
      if (this.fs.exists(configPath)) content = this.fs.readFile(configPath);
    } catch {
      content = "";
    }

    for (const trustKey of this.workspaceTrustKeys(cwd)) {
      content = upsertCodexProjectTrust(content, trustKey);
    }

    this.writeCodexConfig(configPath, content);
  }

  /** The config files Codex loads for a seat, as configuredDeveloperInstructions lists them: the system config, the
   *  user config, the selected profile's file, the legacy managed config (which outranks launch flags), and each
   *  `.codex/config.toml` from cwd up, marked `project` (Codex loads only a trusted project's; any is read here). */
  private visibleConfigLayers(home: string, cwd: string, profile?: string): CodexVisibleLayer[] {
    const managed = nodePath.join(this.codexSystemConfigDir, "managed_config.toml");
    const paths = [
      nodePath.join(this.codexSystemConfigDir, "config.toml"),
      nodePath.join(home, "config.toml"),
      ...(profile ? [nodePath.join(home, `${profile}.config.toml`)] : []),
      managed,
    ];
    const fixed = new Set(paths);
    for (let dir = nodePath.normalize(cwd); nodePath.isAbsolute(dir);) {
      paths.push(nodePath.join(dir, ".codex", "config.toml"));
      const parent = nodePath.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return [...new Set(paths)].map((path) => {
      const layer = { name: path, path, ...(path === managed ? { managed: true } : {}), ...(fixed.has(path) ? {} : { project: true }) };
      try {
        if (!this.fs.exists(path)) return { ...layer, state: "absent" as const };
        return { ...layer, state: "read" as const, content: this.fs.readFile(path) };
      } catch (error) { return { ...layer, state: "unreadable" as const, reason: (error as Error).message.split("\n")[0]! }; }
    });
  }

  /** The launch argument naming the person as the seat's Codex approvals reviewer (codexReviewerArg), from the config files
   *  Codex loads for the seat. Restore's resume path reaches it through `CodexResumeOptions.approvalsReviewerArg`, with only
   *  the seat's Codex home, folder and profile, which is all the trust check below reads.
   *  Codex loads a project's `.codex/config.toml` only in the folders from the project root down to the seat's folder, and
   *  only in a folder it trusts (0.180.0 config loader). Startup trusts the seat's own folder (provisionWorkspaceTrust), so
   *  that folder's file counts when codexTrustsProject finds the trust. Every other project file is left out: the flag
   *  outranks it, so a reviewer named there doesn't hand the person's approvals to automatic review. */
  approvalsReviewerArg(home: string | undefined, seat: { cwd: string; profile?: string }, approval: CodexLaunchApproval | undefined): string {
    if (approval !== "floor" && approval !== "on-request") return "";
    const profile = seat.profile?.trim() || undefined;
    const codexHome = nodePath.dirname(this.resolveCodexConfigPath(home));
    const ownFile = nodePath.join(nodePath.normalize(seat.cwd), ".codex", "config.toml");
    const layers = this.visibleConfigLayers(codexHome, seat.cwd, profile).filter((layer) => !layer.project
      || (layer.path === ownFile && layer.state === "read" && this.codexTrustsProject({ home: codexHome, cwd: seat.cwd, profile }, seat.cwd)));
    return codexReviewerArg(approval, layers, profile);
  }

  /**
   * The launch override that leaves the person's conversation plugin (`openrig@openrig-app`) out of a managed seat's Codex
   * process, when a config file Codex loads for the seat names it, and what the launch can't establish about it. The
   * person's files, cache, trust and conversation are left as they are, and nothing is refused. Restore's resume path
   * reaches it through `CodexResumeOptions.conversationPluginOff`.
   */
  async conversationPluginOff(
    home: string | undefined,
    seat: { cwd: string; profile?: string; launchWrapper?: readonly string[] },
    preResolvedVersion?: CodexVersionProbeResult,
  ): Promise<{ arg: string; notes: string[] }> {
    const layers = this.visibleConfigLayers(nodePath.dirname(this.resolveCodexConfigPath(home)), seat.cwd, seat.profile?.trim() || undefined);
    let version: { value?: string; error?: string };
    if (preResolvedVersion) {
      version = {
        ...(preResolvedVersion.value !== undefined ? { value: preResolvedVersion.value } : {}),
        ...(preResolvedVersion.error !== undefined ? { error: preResolvedVersion.error } : {}),
      };
    } else if (this.detectCodexVersion) {
      try {
        const detected = await this.detectCodexVersion({
          cwd: seat.cwd,
          codexHome: home,
          launchWrapper: seat.launchWrapper,
          launchPath: this.launchPath,
        });
        version = {
          ...(detected.value !== undefined ? { value: detected.value } : {}),
          ...(detected.error !== undefined ? { error: detected.error } : {}),
        };
      } catch (error) {
        version = { error: (error as Error).message.split("\n")[0]! };
      }
    } else {
      try { version = { value: (await this.resolveManagedConfigSettings?.())?.codexVersion }; }
      catch (error) { version = { error: (error as Error).message.split("\n")[0]! }; }
    }
    const plan = codexConversationPluginPlan(layers, version);
    return { arg: plan.off ? ` -c ${shellQuote(CODEX_CONVERSATION_PLUGIN_OFF)}` : "", notes: plan.notes };
  }

  private resolveCodexConfigPath(home: string | undefined = this.codexHome): string {
    const root = home
      ?? nodePath.join(this.fs.homedir ?? os.homedir(), ".codex");
    return nodePath.join(root, "config.toml");
  }

  private readJsonObject(path: string): Record<string, unknown> {
    try {
      if (!this.fs.exists(path)) return {};
      const parsed = JSON.parse(this.fs.readFile(path));
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }

  private readJsonObjectField(source: Record<string, unknown>, key: string): Record<string, unknown> {
    const value = source[key];
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  }

  private workspaceTrustKeys(cwd: string): string[] {
    const keys = new Set<string>([nodePath.resolve(cwd)]);
    try {
      keys.add(fs.realpathSync.native(cwd));
    } catch {
      // Best-effort only.
    }
    return Array.from(keys);
  }

  private async captureFreshThreadId(binding: NodeBinding, updatePrompt: UpdatePromptAttempt): Promise<string | undefined> {
    const target = binding.tmuxPane ?? binding.tmuxSession;
    if (!target || !this.tmux.getPanePid) return undefined;

    for (let attempt = 0; attempt < 20; attempt++) {
      const shellPid = await this.tmux.getPanePid(target);
      if (shellPid) {
        const codexPids = await this.findCodexDescendantPids(shellPid);
        for (const codexPid of codexPids) {
          const threadId = await this.readThreadIdForSeat(binding, codexPid);
          if (threadId) return threadId;
        }
      }
      if (binding.tmuxSession) {
        await this.dismissSkippableCodexUpdatePrompt(binding.tmuxSession, updatePrompt, 1);
        if (updatePrompt.failure) return undefined;
      }
      await this.sleep(250);
    }

    return undefined;
  }

  /** `work`'s result, or null once `deadline` (epoch ms) passes first. The late result is ignored. */
  private async withinDeadline<T>(work: Promise<T>, deadline: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); });
    try {
      return await Promise.race([work, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A fork's own id at launch, from a verified child only (see {@link captureForkIdentity}). Polls for up
   *  to `timeoutMs`, because a fork's record can appear well after the process starts. */
  private async captureVerifiedForkId(binding: NodeBinding, updatePrompt: UpdatePromptAttempt, parentId: string,
    timeoutMs: number): Promise<string | undefined> {
    const deadline = Date.now() + timeoutMs;
    const attempts = Math.max(1, Math.ceil(timeoutMs / 250));
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0 && Date.now() >= deadline) break;
      // Each attempt may wait on a home probe; bound it by the time left, so a stuck probe ends in attention on time.
      const identity = await this.withinDeadline(this.captureForkIdentity(binding, parentId), deadline);
      if (identity) return identity.resumeToken;
      if (binding.tmuxSession) {
        await this.dismissSkippableCodexUpdatePrompt(binding.tmuxSession, updatePrompt, 1);
        if (updatePrompt.failure) return undefined;
      }
      const remaining = Math.min(250, deadline - Date.now());
      if (remaining <= 0) break;
      await this.sleep(remaining);
    }
    return undefined;
  }

  /**
   * #1524 (b): whether the pane's resumed Codex process is proven to hold `resumeToken`. Codex's own records for that
   * exact process (pid and start time) must name the token, read before `deadline`, with the same process observed
   * before and after the read, so a reused pid or a replaced pane proves nothing. A different conversation is a
   * mismatch; anything unread is unknown, never a mismatch or a match.
   */
  /** #1524 (b): `work` under the resume check's deadline. It isn't started at or after the deadline, it races the
   *  deadline, and a value that arrives at or after it is not used (null). It cancels nothing: work already started
   *  runs to its end (an async step may go on to its next read, and synchronous work such as the default record
   *  reader's SQLite queries can't be interrupted at all), so the check can return after the deadline. */
  private async beforeResumeDeadline<T>(work: () => Promise<T> | T, deadline: number): Promise<T | null> {
    if (Date.now() >= deadline) return null;
    const value = await this.withinDeadline(Promise.resolve().then(work), deadline);
    return Date.now() >= deadline ? null : value;
  }

  private async proveResumedProcess(tmuxSession: string, resumeToken: string, deadline: number, home?: string):
    Promise<{ kind: "match"; process: { pid: number; startedAt: string } } | { kind: "mismatch"; threadId: string } | { kind: "unknown"; reason: string; windowEnded?: true }> {
    if (!this.tmux.getPanePid) return { kind: "unknown", reason: "the pane's process can't be read" };
    if (Date.now() >= deadline) return { kind: "unknown", reason: "the resume window ended", windowEnded: true };
    const input = { target: tmuxSession, tmux: this.tmux as { getPanePid(target: string): Promise<number | null> },
      listProcesses: this.listProcesses as never, expectedToken: resumeToken, requireResume: true };
    const before = await this.beforeResumeDeadline(() => observeCodexPaneProcess(input), deadline);
    if (!before && Date.now() >= deadline) return { kind: "unknown", reason: "the resume window ended", windowEnded: true };
    if (!before) return { kind: "unknown", reason: "no single Codex process resuming this conversation was observed in the pane" };
    if (lstartToMinTs(before.process.startedAt) === undefined) {
      return { kind: "unknown", reason: "the resumed Codex process has no readable start time" };
    }
    let evidence: CodexResumeEvidence | null;
    try {
      evidence = await this.beforeResumeDeadline(() => home ? this.readResumeEvidence(before.process.pid, before.process.startedAt!, home) : this.readResumeEvidence(before.process.pid, before.process.startedAt!), deadline);
    } catch (err) {
      return { kind: "unknown", reason: `Codex's records couldn't be read (${(err as Error).message})` };
    }
    if (!evidence) return { kind: "unknown", reason: "reading Codex's records didn't finish inside the resume window", windowEnded: true };
    const after = await this.beforeResumeDeadline(() => observeCodexPaneProcess(input), deadline);
    if (!after && Date.now() >= deadline) return { kind: "unknown", reason: "the resume window ended", windowEnded: true };
    if (after?.fingerprint !== before.fingerprint) {
      return { kind: "unknown", reason: "the resumed Codex process changed during the check" };
    }
    if (!evidence.threadId) return { kind: "unknown", reason: evidence.reason ?? "no_log_row" };
    // A decision is only as current as its last observation: at or past the deadline it decides nothing.
    if (Date.now() >= deadline) return { kind: "unknown", reason: "the resume window ended", windowEnded: true };
    return evidence.threadId === resumeToken
      ? { kind: "match", process: { pid: before.process.pid, startedAt: before.process.startedAt! } }
      : { kind: "mismatch", threadId: evidence.threadId };
  }

  private async verifyResumeLaunch(tmuxSession: string, updatePrompt: UpdatePromptAttempt, opts?: { resumeToken?: string; home?: string }): Promise<HarnessLaunchResult> {
    const quickAttempts = RESUME_QUICK_ATTEMPTS;
    const extendedAttempts = RESUME_EXTENDED_ATTEMPTS;
    const quickSleepMs = RESUME_QUICK_SLEEP_MS;
    const extendedSleepMs = RESUME_EXTENDED_SLEEP_MS;
    // #1524 (b): a managed resume of a known conversation is proven from Codex's own records, inside one wall-clock
    // deadline for the whole existing window. Why it is still unproven, for the attention text at the bound.
    // With a conversation to prove, the deadline prevents acceptance of late wrapped poll or proof values, or of a late
    // match or mismatch. Ordinary poll sleeps request at most the remaining time. Work already started is not cancelled,
    // and scheduling or synchronous work can delay return. The existing update-prompt helper has its own reads,
    // reporting and guarded one-key behaviour outside this deadline.
    const resumeToken = opts?.resumeToken;
    const deadline = Date.now() + this.resumeProofWindowMs;
    let unproven: string | null = null;
    // Ordinary poll sleeps request at most the remaining time; scheduling can delay their completion. False once no time
    // is left.
    const pause = async (ms: number): Promise<boolean> => {
      if (!resumeToken) { await this.sleep(ms); return true; }
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await this.sleep(Math.min(ms, left));
      return Date.now() < deadline;
    };

    // OPR.0.3.3.21 (FR-2): process-alive is NOT proof of a restored
    // conversation. verifyResumeLaunch must NOT return ok:true unless the probe
    // proves `resumed`. Unresolved operator-action gates (update/trust/model)
    // and a bounded poll that never reaches `resumed` are `attention_required`,
    // not launch success.
    //
    // OPR.0.3.4.13: a slow-but-valid Codex resume (boot-in-progress on the
    // original thread, no real gate) gets an extended poll window (~15s) beyond
    // the quick 1.2s. Genuine gates (auth/trust/model/update) still classify
    // within the quick window. Only the awaiting_runtime boot case extends.
    let lastUnresolved: NativeResumeProbeResult | null = null;
    let lastPaneContent = "";
    // Reporting only: the newest screen observed, in capture order (the loop's own capture, then the update helper's
    // later ones in the same iteration), so the result names what was seen last. A resumed or booting screen replaces an
    // older gate. The loop's decisions keep using lastUnresolved.
    let report: { probe: NativeResumeProbeResult; paneContent: string; beforeInput?: true } | null = null;
    // Reporting only: what this verification typed into the pane (only the update helper ever types here).
    const verifierInput = (): "none" | "update_skip_key_sent" | "update_skip_key_failed" =>
      updatePrompt.skipKey === "sent" ? "update_skip_key_sent" : updatePrompt.skipKey === "failed" ? "update_skip_key_failed" : "none";
    const gateFields = (p: NativeResumeProbeResult, pane: string) => ({
      ...(p.code ? { gate: p.code } : {}),
      ...(p.code === "update_gate" ? { gateChoice: isSkippableCodexUpdatePrompt(pane) } : {}),
    });
    let sawRealGate = false;

    const totalAttempts = quickAttempts + extendedAttempts;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      // After the quick phase, only continue if we're in the boot-in-progress
      // case (awaiting_runtime, no real gate). Real gates won't self-resolve.
      if (attempt >= quickAttempts && (sawRealGate || lastUnresolved?.code !== "awaiting_runtime")) {
        break;
      }

      // #1524 (b): with a conversation to prove, no capture starts at or after the deadline, and one that ends after it
      // isn't used (a capture already started isn't cancelled: its second read may still run, its value discarded).
      let paneCommand: Awaited<ReturnType<TmuxAdapter["getPaneCommand"]>>;
      let paneContent: string;
      if (resumeToken) {
        const captured = await this.beforeResumeDeadline(async () =>
          ({ command: await this.tmux.getPaneCommand(tmuxSession), content: await this.captureProbeScreen(tmuxSession) }), deadline);
        if (!captured) break;
        paneCommand = captured.command;
        paneContent = captured.content;
      } else {
        paneCommand = await this.tmux.getPaneCommand(tmuxSession);
        paneContent = await this.captureProbeScreen(tmuxSession);
      }
      lastPaneContent = paneContent;
      let probe = assessNativeResumeProbe({
        runtime: "codex",
        paneCommand,
        paneContent,
      });

      if (probe.code === "returned_to_shell" || probe.code === "awaiting_runtime") {
        const process = resumeToken
          ? await this.beforeResumeDeadline(() => verifyCodexPaneProcess({ target: tmuxSession, tmux: this.tmux as { getPanePid(target: string): Promise<number | null> },
            listProcesses: this.listProcesses as never }), deadline)
          : await verifyCodexPaneProcess({ target: tmuxSession, tmux: this.tmux as { getPanePid(target: string): Promise<number | null> },
            listProcesses: this.listProcesses as never });
        if (process) {
          const current = resumeToken
            ? await this.beforeResumeDeadline(async () => ({
              command: await this.tmux.getPaneCommand(tmuxSession),
              content: await this.captureProbeScreen(tmuxSession),
            }), deadline)
            : { command: await this.tmux.getPaneCommand(tmuxSession), content: await this.captureProbeScreen(tmuxSession) };
          if (!current) break;
          paneCommand = current.command;
          paneContent = current.content;
          lastPaneContent = paneContent;
          probe = assessNativeResumeProbe({ runtime: "codex", paneCommand, paneContent, codexProcessVerified: true });
        }
      }

      if (probe.code === "no_saved_session") {
        return {
          ok: false,
          error: "Codex resume failed: no saved session found for the requested session",
          recovery: "retry_fresh",
          missingConversation: true,
        };
      }

      if (probe.code === "returned_to_shell") {
        // sendShellCommand starts asynchronously, and a shell can remain the
        // pane's wrapper while Codex loads. Use the existing bounded boot wait;
        // this label proves neither launch failure nor readiness. A usable
        // screen is still required here, followed by joined native identity
        // proof in restore before the seat is reported resumed.
        probe = {
          status: "inconclusive", code: "awaiting_runtime",
          detail: "Codex resume has not yet reached an interactive conversation in the launch pane.",
        };
      }

      if (probe.status === "attention_required") {
        return {
          ok: false,
          error: probe.detail,
          recovery: "attention_required",
          ...gateFields(probe, paneContent),
          verifierInput: verifierInput(),
          evidence: paneContent.split("\n").slice(-12).join("\n"),
        };
      }

      if (probe.status === "resumed" && !resumeToken) {
        return { ok: true, resumeToken: undefined, resumeType: undefined };
      }
      if (probe.status === "resumed" && resumeToken) {
        const proof = await this.proveResumedProcess(tmuxSession, resumeToken, deadline, opts?.home);
        if (proof.kind === "match") return { ok: true, resumeToken, resumeType: "codex_id", resumedProcess: proof.process };
        if (proof.kind === "mismatch") {
          const detail = `Codex resume opened a different conversation: the resumed process's records name ${proof.threadId}, not the requested ${resumeToken}.`;
          return {
            ok: false,
            error: `${detail} The session was preserved; nothing was restarted.`,
            recovery: "attention_required",
            resumeMismatch: { opened: proof.threadId },
            resumeDetail: detail,
            verifierInput: verifierInput(),
            evidence: paneContent.split("\n").slice(-12).join("\n"),
          };
        }
        // Unknown is not a failure yet: keep polling inside the window, as a boot still in progress does. The
        // window ending says nothing new, so it doesn't replace the last reason a read gave.
        if (!("windowEnded" in proof) || !unproven) unproven = proof.reason;
        lastUnresolved = { status: "inconclusive", code: "awaiting_runtime", detail: `Codex resume not yet proven: ${proof.reason}.` };
        report = { probe, paneContent };
        if (Date.now() >= deadline) break;
        const sleepMs = attempt < quickAttempts ? quickSleepMs : extendedSleepMs;
        if (attempt < totalAttempts - 1 && !(await pause(sleepMs))) break;
        continue;
      }

      report = { probe, paneContent }; // resumed returned above, so this screen is unresolved
      if (probe.code === "update_gate") {
        updatePrompt.observed = undefined;
        const dismissed = await this.dismissSkippableCodexUpdatePrompt(tmuxSession, updatePrompt, 1);
        // The helper's own captures came after this one: report its newest, whatever it showed.
        const helperSaw = helperObservation(updatePrompt);
        if (helperSaw) report = helperSaw;
        if (updatePrompt.failure) return updatePrompt.failure;
        if (dismissed) {
          lastUnresolved = null;
          sawRealGate = false;
          const sleepMs = attempt < quickAttempts ? quickSleepMs : extendedSleepMs;
          if (attempt < totalAttempts - 1 && !(await pause(sleepMs))) break;
          continue;
        }
        lastUnresolved = probe;
        sawRealGate = true;
      } else if (probe.status === "inconclusive") {
        lastUnresolved = probe;
        if (probe.code !== "awaiting_runtime") {
          sawRealGate = true;
        }
      }

      const sleepMs = attempt < quickAttempts ? quickSleepMs : extendedSleepMs;
      if (attempt < totalAttempts - 1 && !(await pause(sleepMs))) break;
    }

    // Report the newest screen observed; a resumed or booting one names no gate. The loop's own decisions above used
    // lastUnresolved. The text follows the newest screen too, so an older gate's text never stands for a newer screen.
    const shown = report && report.probe.status !== "resumed" && report.probe.code !== "awaiting_runtime" ? report : null;
    const unprovenDetail = unproven && report?.probe.status === "resumed"
      ? `Codex resume could not be proven within the resume window: ${unproven}.`
      : null;
    const unprovenText = unprovenDetail ? `${unprovenDetail} The session was preserved; nothing was restarted.` : null;
    const newestText = unprovenText ? unprovenText : shown ? shown.probe.detail
      : report?.probe.status === "resumed" ? "Codex resume could not be confirmed: the last screen observed looked ready, but the resume check ended before proving a restored conversation."
        : report ? report.probe.detail
          : lastUnresolved?.detail;
    return {
      ok: false,
      error: newestText
        ?? "Codex resume could not be confirmed: the process is alive but a restored conversation was never proven.",
      recovery: "attention_required",
      // The gate on that screen, if any. A boot still in progress names no gate.
      ...(shown ? gateFields(shown.probe, shown.paneContent) : {}),
      ...(shown?.beforeInput ? { screenBeforeInput: true as const } : {}),
      // With a conversation to prove and no gate on the newest screen, the end is "not proven": whatever the last frame
      // was (a boot, a ready screen, or no capture at all before the deadline), the resumed Codex may be running.
      ...(resumeToken && !shown ? { resumeUnproven: true as const } : {}),
      ...(unprovenDetail ? { resumeDetail: unprovenDetail } : {}),
      verifierInput: verifierInput(),
      evidence: (report?.paneContent ?? lastPaneContent).split("\n").slice(-12).join("\n"),
    };
  }

  private async findCodexDescendantPids(parentPid: number): Promise<number[]> {
    const processes = await this.listProcesses();
    return findCodexDescendantPids(processes, parentPid);
  }

  private async readThreadIdFromLogs(pid: number, home: string | undefined = this.codexHome): Promise<string | undefined> {
    return readCodexThreadIdFromCandidateHomes(
      pid,
      home ? [] : [await this.resolveHomeDirByPid(pid), this.fs.homedir, os.homedir()],
      (path) => this.fs.exists(path),
      home,
    );
  }

  private launchCommand(command: string, home: string | undefined = this.codexHome): string {
    const env = [this.launchPath !== undefined ? `PATH=${shellQuote(this.launchPath)}` : "", home ? `CODEX_HOME=${shellQuote(home)}` : ""].filter(Boolean);
    return env.length ? `env ${env.join(" ")} ${command}` : command;
  }
}

function hashContent(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function upsertCodexProjectTrust(content: string, projectPath: string): string {
  const path = ["projects", projectPath];
  const header = `[projects.${JSON.stringify(projectPath)}]`;
  const lines = content.length > 0 ? content.split("\n") : [];
  const headerIndex = findTomlTable(lines, path);

  if (headerIndex === -1) {
    if (tomlDefines(content, path)) return content;
    const trimmed = content.trimEnd();
    const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : "";
    return `${prefix}${header}\ntrust_level = "trusted"\n`;
  }

  let nextSectionIndex = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (lines[i]!.trim().startsWith("[")) {
      nextSectionIndex = i;
      break;
    }
  }

  const trustIndex = lines.findIndex((line, index) => index > headerIndex && index < nextSectionIndex && line.trim().startsWith("trust_level"));
  if (trustIndex >= 0) {
    lines[trustIndex] = 'trust_level = "trusted"';
  } else {
    lines.splice(headerIndex + 1, 0, 'trust_level = "trusted"');
  }

  return `${lines.join("\n").replace(/\n*$/, "\n")}`;
}

// ── OPR.0.4.3.33 hook-trust-autoclear ────────────────────────────────────────────────────
// Pre-write Codex's OWN hook trust record so the daemon's provisioned (unmanaged) inline
// activity hooks are trusted on every path (launch/adopt/reconcile) without a manual `/hooks`
// "Trust all" keystroke. Codex is a private impl; the key+hash below are REPRODUCED from the
// open source (RTFM, cited) and are PROVISIONAL until pinned by a byte-for-byte read-back of a
// real Codex `[hooks.state]` after `/hooks`->"Trust all" (the QA VM proof — see the unit test
// fixture marked PIN-TO-VM). A mismatch is fail-safe: Codex re-shows the gate and the launch-time
// review remains visible for the operator — never a blanket trust keystroke.
//
// RTFM sources (cite):
//   - https://developers.openai.com/codex/hooks
//   - openai/codex PR #20321 "hook trust metadata and enforcement" (merge commit 0452dca;
//     typed-identity commit ffcc9cc) — key file codex-rs/hooks/src/engine/discovery.rs.
//   - openai/codex issue #21615 (the `[hooks.state]` pre-write workaround for exactly this
//     local-wrapper-installer case) + #23259 (positional path-keying fragility).
//
// KEY — codex-rs/hooks/src/lib.rs `hook_key`:
//   `{key_source}:{event_label}:{group_index}:{handler_index}`
//   - key_source: `std::fs::canonicalize(~/.codex/config.toml).display()` (the config source
//     layer identity; confirmed by codex-rs/app-server/tests/suite/v2/hooks_list.rs which keys
//     `{canonicalize(config.toml).display()}:pre_tool_use:0:0`).
//   - event_label: `hook_event_key_label()` — SessionStart→session_start,
//     UserPromptSubmit→user_prompt_submit, Stop→stop, PermissionRequest→permission_request.
//   - group_index/handler_index: positional. Our managed block writes exactly one
//     `[[hooks.<Ev>]]` group (0) with one `[[hooks.<Ev>.hooks]]` handler (0) per event ⇒ 0:0.
//     (Positional keying is a known upstream fragility (#23259); if a user pre-authored hooks
//     for the same event in the same layer our index would shift → gate reappears → fail-safe.)
//
// HASH — codex-rs/hooks/src/engine/discovery.rs `command_hook_hash`
//        → codex-rs/config/src/fingerprint.rs `version_for_toml`:
//   hash = "sha256:" + hex( sha256( canonical_json( toml_value( NormalizedHookIdentity ) ) ) )
//   NormalizedHookIdentity { event_name: <label>, #[serde(flatten)] group: MatcherGroup }
//   MatcherGroup { matcher: Option<String>, hooks: Vec<HookHandlerConfig> }
//   HookHandlerConfig::Command (codex-rs/config/src/hook_config.rs, `#[serde(tag="type")]`,
//     rename "command"): { command: String, commandWindows: Option, timeout(=timeout_sec):
//     Option<u64>, async: bool, statusMessage: Option }
//   Load-bearing serialization facts:
//     * `TomlValue::try_from` DROPS None fields (TOML has no null) → matcher / commandWindows /
//       statusMessage are omitted for our hooks; `async` is a plain bool (not Option) so
//       `async = false` IS present.
//     * event_name uses the snake_case label (session_start …), NOT the CamelCase event.
//     * `version_for_toml` converts the TomlValue → serde_json Value, `canonical_json` sorts
//       every object's keys recursively, then sha256's the COMPACT JSON bytes. serde_json's
//       compact output (no spaces, `/` unescaped, `"`/`\` JSON-escaped) matches JSON.stringify.
//   CONFIDENCE: the HASH is fully deterministic from the open source (JSON+sha256) — HIGH.
//   The KEY's exact key_source canonical form + the positional indices are what the VM
//   read-back must confirm — PROVISIONAL until then.

const CODEX_HOOK_EVENT_KEY_LABEL: Record<(typeof OPENRIG_ACTIVITY_HOOK_EVENTS)[number], string> = {
  SessionStart: "session_start",
  UserPromptSubmit: "user_prompt_submit",
  Stop: "stop",
  PermissionRequest: "permission_request",
};

export interface CodexHookTrustInput {
  /** Codex hook_key source identity: canonicalized `~/.codex/config.toml` path. */
  keySource: string;
  /** The command as Codex DESERIALIZES it — `node "<relay>"` (no outer TOML quote delimiters). */
  command: string;
  /** Our authored hook timeout (seconds). */
  timeoutSec: number;
  /** None for our hooks; folded into the hash when present (kept for faithful reproduction). */
  matcher?: string | null;
  /** None for our hooks; folded into the hash when present. */
  statusMessage?: string | null;
  /** Positional group index within the event's matcher-group list (our hooks: 0). */
  groupIndex?: number;
  /** Positional handler index within the group's handler list (our hooks: 0). */
  handlerIndex?: number;
}

/**
 * Reproduce Codex's persisted hook trust `{ key, trusted_hash }` for one authored activity
 * hook. Pure + deterministic. See the block comment above for the full RTFM derivation and the
 * PROVISIONAL-until-VM-read-back caveat.
 */
export function computeCodexHookTrust(
  event: (typeof OPENRIG_ACTIVITY_HOOK_EVENTS)[number],
  input: CodexHookTrustInput,
): { key: string; hash: string } {
  const label = CODEX_HOOK_EVENT_KEY_LABEL[event];
  const groupIndex = input.groupIndex ?? 0;
  const handlerIndex = input.handlerIndex ?? 0;
  const key = `${input.keySource}:${label}:${groupIndex}:${handlerIndex}`;
  // NormalizedHookIdentity exactly as `TomlValue::try_from` would build it (None fields dropped), hashed by the shared
  // recipe in codex-hook-trust.cjs.
  return { key, hash: codexHookTrust.codexHookHash(label, input) };
}

/**
 * OPR.0.4.3.33 — idempotent, non-clobbering, section-scoped writer for a single
 * `[hooks.state."<key>"] trusted_hash = "<hash>"` record. Mirrors upsertCodexProjectTrust:
 * find the table by its key in any spelling (or create it), splice ONLY its `trusted_hash` line, leave every other
 * `[hooks.state]` / `[projects]` entry and the managed hook block byte-identical. Same key+hash
 * ⇒ no-op. Only called for our authored inline or verified owned plugin keys (never blanket trust).
 */
/** Whether a config document, profiles included, holds any `hooks.state` choice for one of openrig-core's own hooks. */
function holdsOwnHookChoice(doc: unknown): boolean {
  const prefix = `${CODEX_CORE_PLUGIN_KEY}:hooks/codex.json:`;
  return !!doc && typeof doc === "object"
    && (Object.keys((doc as { hooks?: { state?: object } }).hooks?.state ?? {}).some((key) => key.startsWith(prefix))
      || Object.values(doc).some(holdsOwnHookChoice));
}

export function upsertCodexHookTrust(content: string, key: string, hash: string, field: "trusted_hash" | "trusted_content_hash" = "trusted_hash"): string {
  const path = ["hooks", "state", key];
  const header = `[hooks.state.${JSON.stringify(key)}]`;
  const trustLine = `${field} = ${JSON.stringify(hash)}`;
  const lines = content.length > 0 ? content.split("\n") : [];
  const headerIndex = findTomlTable(lines, path);

  if (headerIndex === -1) {
    if (tomlDefines(content, path)) return content;
    const trimmed = content.trimEnd();
    const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : "";
    return `${prefix}${header}\n${trustLine}\n`;
  }

  const topLevel = lineStartsAtDocumentLevel(content);
  let nextSectionIndex = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i++) {
    if (topLevel[i] && lines[i]!.trim().startsWith("[")) {
      nextSectionIndex = i;
      break;
    }
  }

  // Declaration keys may be quoted. Keep owned-plugin content-approval handling unchanged.
  const matchesField = (line: string) => field === "trusted_hash"
    ? /^(?:trusted_hash|"trusted_hash"|'trusted_hash')\s*=/.test(line.trim())
    : line.trim().startsWith(field);
  const hashIndex = lines.findIndex(
    (line, index) => index > headerIndex && index < nextSectionIndex && topLevel[index] && matchesField(line),
  );
  if (hashIndex >= 0) {
    lines[hashIndex] = trustLine;
  } else {
    lines.splice(headerIndex + 1, 0, trustLine);
  }

  return field === "trusted_content_hash" ? lines.join("\n") : `${lines.join("\n").replace(/\n*$/, "\n")}`;
}

const LAUNCH_INSTRUCTIONS_PREAMBLE = "OpenRig seat guidance for this session follows. Where it conflicts with AGENTS.md guidance in the repository or the Codex home, follow AGENTS.md.";

/** Codex's default `project_doc_max_bytes`: it reads the project's AGENTS.md files, root first, up to this many bytes (#4247). */
const CODEX_PROJECT_DOC_MAX_BYTES = 32 * 1024;

/** Codex config keys that change which project documents it reads, or how much of them: one set in any visible layer
 *  leaves the launch carrying every block (#4247). */
const CODEX_PROJECT_DOC_KEYS = ["project_doc_max_bytes", "project_root_markers", "project_doc_fallback_filenames"];

/** Codex 0.164.0 or later, where `developer_instructions` is a declared config key (#875). */
export function codexAcceptsDeveloperInstructions(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  return parseInt(match[1]!, 10) > 0 || parseInt(match[2]!, 10) >= 164;
}

/** Codex 0.178.0 or later restores each thread's saved workspace roots on resume and refuses `--add-dir` (#5016). */
export { codexResumeKeepsSavedRoots };

function holdsKey(value: unknown, key: string): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => holdsKey(item, key));
  return Object.entries(value).some(([name, item]) => name === key || holdsKey(item, key));
}

/** A parsed config's `projects` entry for exactly this path (table, inline or dotted form alike), or undefined when it has none. */
function projectEntry(config: unknown, path: string): unknown {
  const projects = config && typeof config === "object" ? (config as { projects?: unknown }).projects : undefined;
  return projects && typeof projects === "object" && Object.hasOwn(projects, path) ? (projects as Record<string, unknown>)[path] : undefined;
}

export function isCodex013xOrLater(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = parseInt(match[1]!, 10);
  const minor = parseInt(match[2]!, 10);
  if (major > 0) return true;
  return minor >= 130;
}

// OPR.0.4.1.10 B2 — true for a real TOML `[features]` table header in ANY valid spelling.
// Normalize-and-compare (not incremental regex): a table header is `[ <key> ]` optionally
// followed by a comment. Per the TOML v1.0.0 spec (toml.io/en/v1.0.0, Keys/Table): whitespace
// around the bracketed key is ignored (`[ features ]` == `[features]`), and the key may be bare
// (`features`) or quoted as a basic/literal string (`"features"` / `'features'`) — all denote the
// same `features` table. A leading-`#` line is a comment, never a section. The `[^[\]]*` body
// excludes the array-of-tables `[[...]]` form. Used by BOTH feature upserts (DRY) so no header
// spelling is missed — a missed header appends a duplicate table that Codex 0.139 --strict-config
// rejects (config-could-not-be-loaded).
function isCodexFeaturesHeader(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.startsWith("#")) return false;
  const match = /^\[([^[\]]*)\]\s*(#.*)?$/.exec(trimmed);
  if (!match) return false;
  let key = match[1]!.trim();
  if (
    key.length >= 2 &&
    ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'")))
  ) {
    key = key.slice(1, -1);
  }
  return key === "features";
}

function upsertCodexHooksFeature(content: string): string {
  const lines = content.length > 0 ? content.replace(/\n*$/, "").split("\n") : [];
  const featuresIndex = lines.findIndex(isCodexFeaturesHeader);

  if (featuresIndex === -1) {
    const prefix = lines.length > 0 ? `${lines.join("\n")}\n\n` : "";
    return `${prefix}[features]\ncodex_hooks = true\n`;
  }

  let nextSectionIndex = lines.length;
  for (let i = featuresIndex + 1; i < lines.length; i++) {
    if (lines[i]!.trim().startsWith("[")) {
      nextSectionIndex = i;
      break;
    }
  }

  const flagIndex = lines.findIndex((line, index) =>
    index > featuresIndex &&
    index < nextSectionIndex &&
    line.trim().startsWith("codex_hooks")
  );
  if (flagIndex >= 0) {
    lines[flagIndex] = "codex_hooks = true";
  } else {
    lines.splice(featuresIndex + 1, 0, "codex_hooks = true");
  }

  return `${lines.join("\n")}\n`;
}

// OPR.0.4.1.10 FR-A — config-layer activity-hook projection.
const OPENRIG_ACTIVITY_HOOKS_BEGIN = "# BEGIN OPENRIG MANAGED ACTIVITY HOOKS";
/** The status Codex shows while OpenRig's hooks.json activity hook runs; it also marks the group as OpenRig's. */
const OPENRIG_ACTIVITY_STATUS = "OpenRig activity";
const OPENRIG_ACTIVITY_HOOKS_END = "# END OPENRIG MANAGED ACTIVITY HOOKS";

function parseParkedActivityHookDisables(saved: string): Set<string> {
  const record = JSON.parse(saved) as { schema?: unknown; disabledEvents?: unknown } | null;
  if (!record || record.schema !== 1 || Object.keys(record).some(key => key !== "schema" && key !== "disabledEvents")
    || !Array.isArray(record.disabledEvents) || !record.disabledEvents.every(event => typeof event === "string"
      && (OPENRIG_ACTIVITY_HOOK_EVENTS as readonly string[]).includes(event))) throw new Error("unsupported activity-hook choice record");
  return new Set(record.disabledEvents as string[]);
}

/**
 * Idempotently write the OpenRig activity hooks into a Codex config.toml: pin
 * `[features].hooks = true` (canonical key) and a sentinel-wrapped managed block of
 * inline `[[hooks.<Event>]]` stanzas (one representation per layer — never a sibling
 * hooks.json). Re-running with the same relay path is a no-op; a changed daemon path
 * replaces the block. `command` is a TOML literal string so the absolute relay path
 * needs no escaping; the inner double-quotes quote the path arg for the shell Codex
 * runs the hook under. No matcher (verified on 0.139: no-matcher fires for every
 * turn-scope event).
 */
/** Static event arrays cannot be extended with [[hooks.Event]]. Convert just those assignments to table arrays. */
function expandStaticCodexHookArrays(content: string): string {
  let before: { hooks?: Record<string, unknown> };
  try { before = parseToml(content); } catch { return content; }
  const lines = content.split("\n");
  const topLevel = lineStartsAtDocumentLevel(content);
  let table: string[] = [];
  const converted: Record<string, unknown> = {};
  const expected = parseToml(content) as { hooks?: Record<string, unknown> };
  const removed = new Set<number>();
  for (let at = 0; at < lines.length; at++) {
    if (!topLevel[at]) continue;
    const line = lines[at]!;
    const header = tomlTableHeaderPath(line) ?? tomlArrayTableHeaderPath(line);
    if (header) { table = header; continue; }
    // Parse the key rather than guessing how the person quoted or dotted it.
    const equals = line.indexOf("=");
    if (equals < 0) continue;
    let key: unknown;
    try { key = parseToml(`${line.slice(0, equals)} = true`); } catch { continue; }
    const keys: string[] = [];
    while (key && typeof key === "object" && Object.keys(key).length === 1) {
      const name = Object.keys(key)[0]!; keys.push(name); key = (key as Record<string, unknown>)[name];
    }
    const path = [...table, ...keys];
    if (path.length !== 2 || path[0] !== "hooks" || !(OPENRIG_ACTIVITY_HOOK_EVENTS as readonly string[]).includes(path[1]!)) continue;
    const event = path[1]!;
    if (!Array.isArray(before.hooks?.[event])) continue;
    if (before.hooks[event].length > 0) converted[event] = before.hooks[event];
    else delete expected.hooks![event];
    let end = at + 1;
    while (end < lines.length && !topLevel[end]) end++;
    for (let row = at; row < end; row++) removed.add(row);
  }
  if (removed.size === 0) return content;
  const next = `${lines.filter((_, at) => !removed.has(at)).join("\n").trimEnd()}\n\n${Object.keys(converted).length > 0 ? stringifyToml({ hooks: converted }) : ""}`;
  try { return sameToml(withoutEmptyHookTables(parseToml(next)), withoutEmptyHookTables(expected)) ? next : content; } catch { return content; }
}

function upsertCodexActivityHooks(content: string, relayPath: string): string {
  content = expandStaticCodexHookArrays(content);
  const command = `'node "${relayPath}"'`;
  const current = `node "${relayPath}"`;
  let next = upsertCodexFeaturesHooksEnabled(content);
  // Keep unmarked groups at their existing positions; a partial set still needs its other events.
  next = retargetOpenRigRelayGroups(next, command, current) ?? next;
  const pattern = new RegExp(
    `${escapeRegExp(OPENRIG_ACTIVITY_HOOKS_BEGIN)}([\\s\\S]*?)${escapeRegExp(OPENRIG_ACTIVITY_HOOKS_END)}\\n?`,
    "m"
  );
  const outside = next.replace(pattern, (_span, inner: string) => {
    const kept = keptInActivityBlock(inner, current);
    return kept ? `${kept}\n` : "";
  });
  let document: unknown;
  try { document = parseToml(outside); } catch { return next; }
  // Keep an existing managed position when an unmarked copy already sits outside the block.
  const managed = new Set(tomlSections(pattern.exec(next)?.[1] ?? "", current)
    .filter(section => section.openRig && section.path.length === 2).map(section => section.path[1]));
  const missing = OPENRIG_ACTIVITY_HOOK_EVENTS.filter(event => managed.has(event) || openRigInlineGroupIndex(document, event, current) < 0);
  const stanzas = missing.map(ev => `[[hooks.${ev}]]\n[[hooks.${ev}.hooks]]\ntype = "command"\ncommand = ${command}\ntimeout = 5`).join("\n\n");
  const block = stanzas ? `${OPENRIG_ACTIVITY_HOOKS_BEGIN}\n${stanzas}\n${OPENRIG_ACTIVITY_HOOKS_END}\n` : "";
  if (pattern.test(next)) {
    return next.replace(pattern, (_span, inner: string) => {
      const kept = keptInActivityBlock(inner, current);
      return kept ? `${block}\n${kept}\n` : block;
    });
  }
  if (!block) return next;
  const prefix = next.replace(/\n*$/, "");
  return prefix.length > 0 ? `${prefix}\n\n${block}` : block;
}

/**
 * What else sits between OpenRig's activity-hook markers. When Codex saves config.toml (its "Trust all", say), a
 * table it rewrites loses its file position and is printed after the last hook group, which can be inside our
 * block: Codex 0.164.0 rewrites all of `[hooks.state]` this way. Every section but OpenRig's own activity groups is
 * kept whole, with the comments just above it.
 */
function keptInActivityBlock(inner: string, current?: string, ours?: (group: unknown) => boolean): string {
  const lines = inner.split("\n");
  return tomlSections(inner, current, ours).filter((section) => !section.openRig)
    .map(({ start, end }) => lines.slice(start, end).join("\n")).join("\n").trim();
}

/** Point every inline group that runs OpenRig's relay (from any install) at `command` (TOML text), in place; null when
 *  there's none, or the file can't be read as TOML. Only those groups' own `command` lines change: a person's groups,
 *  their other text and every position stay as they are. */
function retargetOpenRigRelayGroups(content: string, command: string, current: string): string | null {
  let document: unknown;
  try { document = parseToml(content); } catch { return null; }
  if (!OPENRIG_ACTIVITY_HOOK_EVENTS.some((event) => openRigInlineGroupIndex(document, event, current) >= 0)) return null;
  const lines = content.split("\n");
  const topLevel = lineStartsAtDocumentLevel(content);
  for (const { header, end, path, openRig } of tomlSections(content, current)) {
    if (!openRig || path.length !== 3) continue;
    for (let at = header + 1; at < end; at++) if (topLevel[at] && /^\s*command\s*=/.test(lines[at]!)) lines[at] = `command = ${command}`;
  }
  return lines.join("\n");
}

/** One table section of a config: its header line's index, the lines it spans with the comments and blank lines just
 *  above it, and its decoded key path. `openRig` marks OpenRig's own activity groups: a `[[hooks.<event>]]` for one of
 *  OpenRig's events and the sections under it, when, read on their own, they run nothing but OpenRig's relay. */
type TomlSection = { start: number; header: number; end: number; path: string[]; openRig: boolean };

/** `text` split at its real table headers, never at text inside a string or an array. Lines before the first header
 *  belong to no section. `ours` says which groups are OpenRig's (default: any that runs nothing but its relay). */
function tomlSections(text: string, current?: string, ours: (group: unknown) => boolean = (group) => runsOnlyOpenRigRelay(group, current)): TomlSection[] {
  const lines = text.split("\n");
  const topLevel = lineStartsAtDocumentLevel(text);
  const sections: TomlSection[] = [];
  for (const [at, line] of lines.entries()) {
    if (!topLevel[at] || !line.trim().startsWith("[")) continue;
    const path = tomlArrayTableHeaderPath(line) ?? tomlTableHeaderPath(line);
    if (!path) continue;
    let start = at;
    while (start > 0 && topLevel[start - 1] && /^\s*(?:#.*)?$/.test(lines[start - 1]!)) start--;
    const previous = sections.at(-1);
    if (previous) previous.end = start;
    sections.push({ start, header: at, end: lines.length, path, openRig: false });
  }
  const events: readonly string[] = OPENRIG_ACTIVITY_HOOK_EVENTS;
  const under = (section: TomlSection, event: string) => section.path[0] === "hooks" && section.path[1] === event;
  for (let first = 0; first < sections.length; first++) {
    const { path } = sections[first]!;
    const event = path[1]!;
    if (path[0] !== "hooks" || !events.includes(event) || path.length > 3 || (path.length === 3 && path[2] !== "hooks")) continue;
    let last = first;
    while (path.length === 2 && last + 1 < sections.length && sections[last + 1]!.path.length > 2 && under(sections[last + 1]!, event)) last++;
    let group: unknown;
    try {
      const hooks = (parseToml(lines.slice(sections[first]!.start, sections[last]!.end).join("\n")) as { hooks?: Record<string, unknown> }).hooks?.[event];
      // A group's own header gives a list holding it; a handler stanza on its own reads as the group it adds to.
      group = path.length === 2 ? (Array.isArray(hooks) && hooks.length === 1 ? hooks[0] : null) : hooks;
    } catch { group = null; }
    if (ours(group)) for (let at = first; at <= last; at++) sections[at]!.openRig = true;
    first = last;
  }
  return sections;
}

// New trust is written under one key per hook: the file's resolved path, or its plain path when it isn't on the real
// filesystem. Codex versions may spell a linked file or folder differently; such a hook can need review again.
function codexHookTrustSource(file: string): string {
  try { return fs.realpathSync.native(file); } catch { return file; }
}

// Every spelling an OpenRig activity hook's state may already be recorded under (the supplied path, the resolved folder
// plus the file name, the resolved file). Read for a person's existing choices and moved on removal; never trusted here.
function codexHookSourcePaths(file: string): string[] {
  const sources = new Set([file]);
  try { sources.add(nodePath.join(fs.realpathSync.native(nodePath.dirname(file)), nodePath.basename(file))); } catch { /* folder may not exist yet */ }
  try { sources.add(fs.realpathSync.native(file)); } catch { /* file may not exist yet */ }
  return [...sources];
}

/** A hooks.json document as Codex reads it: `hooks` maps each event to matcher groups, each with a `hooks` list. */
function parseCodexHooksJson(content: string): { hooks: Record<string, unknown[]> } {
  const value: unknown = JSON.parse(content);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not a JSON object");
  const record = value as Record<string, unknown>;
  if (record.hooks === undefined) record.hooks = {};
  const hooks = record.hooks;
  if (hooks === null || typeof hooks !== "object" || Array.isArray(hooks)
    || Object.values(hooks).some((groups) => !Array.isArray(groups)
      || groups.some((group) => group === null || typeof group !== "object" || !Array.isArray((group as { hooks?: unknown }).hooks)))) {
    throw new Error("expected hooks to map each event to matcher groups with a hooks list");
  }
  return record as { hooks: Record<string, unknown[]> };
}

/** Trust records, empty groups and OpenRig's own handlers do not choose the person's hook source. */
function hasCodexHookHandlers(hooks: unknown, source: "inline" | "json"): boolean {
  if (!hooks || typeof hooks !== "object") return false;
  return Object.values(hooks).some(groups => Array.isArray(groups) && groups.some(group => {
    if (source === "inline" ? runsOnlyOpenRigRelay(group) : isOpenRigActivityGroup(group)) return false;
    const handlers = (group as { hooks?: unknown } | null)?.hooks;
    return Array.isArray(handlers) && handlers.length > 0;
  }));
}

function openRigActivityGroup(command: string): { hooks: Array<Record<string, unknown>> } {
  return { hooks: [{ type: "command", command, timeout: 5, statusMessage: OPENRIG_ACTIVITY_STATUS }] };
}

/** Where OpenRig's activity relay ships, in this install or an earlier one (the absolute path moves on upgrade). */
const OPENRIG_ACTIVITY_RELAY_SUFFIX = "/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs";

/** A hook command that runs OpenRig's own shipped activity relay, not a person's script that shares its name. */
function isOpenRigRelayCommand(command: unknown): boolean {
  const relay = typeof command === "string" ? /^node "(.*)"$/.exec(command)?.[1] : undefined;
  return relay !== undefined && relay.replaceAll("\\", "/").endsWith(OPENRIG_ACTIVITY_RELAY_SUFFIX);
}

/** OpenRig's own group, exactly as it authors it: no matcher, and one handler with only our fields, our status and
 *  timeout, running OpenRig's shipped relay. Anything else is a person's group and is left alone. */
function isOpenRigActivityGroup(group: unknown): boolean {
  if (group === null || typeof group !== "object") return false;
  const { hooks, ...rest } = group as { hooks?: unknown };
  if (Object.keys(rest).length > 0 || !Array.isArray(hooks) || hooks.length !== 1) return false;
  const handler = hooks[0];
  if (handler === null || typeof handler !== "object") return false;
  const { type, command, timeout, statusMessage, ...extra } = handler as Record<string, unknown>;
  return Object.keys(extra).length === 0 && type === "command" && timeout === 5 && statusMessage === OPENRIG_ACTIVITY_STATUS
    && isOpenRigRelayCommand(command);
}

type CodexHookState = Record<string, Record<string, unknown>>;

function codexHookStateOf(document: unknown): CodexHookState {
  return (document as { hooks?: { state?: CodexHookState } } | null)?.hooks?.state ?? {};
}

/** Whether two TOML values hold the same content. smol-toml 1.9 parses tables with a null prototype (1.8 gave them
 *  Object's), and isDeepStrictEqual also compares prototypes, so a table OpenRig builds never equaled the same table
 *  parsed back (#2720). Both sides' tables are compared as plain objects; other objects, such as dates, as they are. */
function sameToml(a: unknown, b: unknown): boolean {
  const plain = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(plain);
    if (value === null || typeof value !== "object") return value;
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plain(entry)]));
  };
  return isDeepStrictEqual(plain(a), plain(b));
}

/** A parsed config without an empty `hooks.state`, or then an empty `hooks`: the text drops a table with its last
 *  entry, and an empty table means the same as none. */
function withoutEmptyHookTables(document: unknown): unknown {
  const { hooks, ...rest } = document as { hooks?: Record<string, unknown> };
  if (hooks === undefined) return document;
  const { state, ...otherHooks } = hooks;
  const kept = state !== undefined && Object.keys(state as object).length > 0 ? hooks : otherHooks;
  return Object.keys(kept).length > 0 ? { ...rest, hooks: kept } : rest;
}

/** The index of OpenRig's inline group for `event` among a parsed config.toml's inline groups, or -1. */
function openRigInlineGroupIndex(document: unknown, event: string, current?: string): number {
  const groups = (document as { hooks?: Record<string, unknown> } | null)?.hooks?.[event];
  if (!Array.isArray(groups)) return -1;
  return groups.findIndex((group) => {
    const handlers = (group as { hooks?: unknown } | null)?.hooks;
    const handler = Array.isArray(handlers) && handlers.length === 1 ? handlers[0] as Record<string, unknown> | null : null;
    return !!handler && handler.type === "command" && Number(handler.timeout) === 5 && (isOpenRigRelayCommand(handler.command) || (current !== undefined && handler.command === current));
  });
}

/** An inline group exactly as OpenRig writes it (upsertCodexActivityHooks): no other field on the group, and one handler
 *  with only `type = "command"`, `timeout = 5` and a command running OpenRig's relay (from any install, or `current`).
 *  runtime-config's removal takes only these; a group with anything changed is the person's. */
function isExactOpenRigInlineGroup(group: unknown, current?: string): boolean {
  if (group === null || typeof group !== "object" || Array.isArray(group)) return false;
  const { hooks, ...rest } = group as { hooks?: unknown };
  if (Object.keys(rest).length > 0 || !Array.isArray(hooks) || hooks.length !== 1) return false;
  const handler = hooks[0];
  if (handler === null || typeof handler !== "object" || Array.isArray(handler)) return false;
  const { type, command, timeout, ...extra } = handler as Record<string, unknown>;
  return Object.keys(extra).length === 0 && type === "command" && Number(timeout) === 5
    && (isOpenRigRelayCommand(command) || (current !== undefined && command === current));
}

/** How many of OpenRig's own unchanged activity groups a home's config (inline) and hooks.json hold for an event. */
function openRigActivityGroupCount(files: { config: string | null; hooks: string | null }, event: string, current?: string): number {
  let count = 0;
  try { const inline = (parseToml(files.config ?? "") as { hooks?: Record<string, unknown> }).hooks?.[event]; if (Array.isArray(inline)) count += inline.filter((group) => isExactOpenRigInlineGroup(group, current)).length; } catch { /* unreadable: none counted */ }
  try { if (files.hooks !== null) count += (parseCodexHooksJson(files.hooks).hooks[event] ?? []).filter(isOpenRigActivityGroup).length; } catch { /* unreadable: none counted */ }
  return count;
}

/** The groups that run nothing but OpenRig's relay yet aren't exactly what OpenRig writes: changed by the person. */
function editedOpenRigActivityGroups(files: { config: string | null; hooks: string | null }, current?: string): Array<{ event: string; file: "inline" | "json" }> {
  const found: Array<{ event: string; file: "inline" | "json" }> = [];
  for (const event of OPENRIG_ACTIVITY_HOOK_EVENTS) {
    try {
      const inline = (parseToml(files.config ?? "") as { hooks?: Record<string, unknown> }).hooks?.[event];
      if (Array.isArray(inline) && inline.some((group) => runsOnlyOpenRigRelay(group, current) && !isExactOpenRigInlineGroup(group, current))) found.push({ event, file: "inline" });
    } catch { /* unreadable: nothing to name */ }
    try {
      if (files.hooks !== null && (parseCodexHooksJson(files.hooks).hooks[event] ?? []).some((group) => runsOnlyOpenRigRelay(group, current) && !isOpenRigActivityGroup(group))) found.push({ event, file: "json" });
    } catch { /* unreadable: nothing to name */ }
  }
  return found;
}

/** "a", "a and b", "a, b and c". */
function listWords(words: readonly string[]): string {
  return words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** An inline group that runs nothing but OpenRig's relay: every command on it or its handlers is OpenRig's shipped relay,
 *  from any install, or `current`. A person's group with a command of their own is theirs. */
function runsOnlyOpenRigRelay(group: unknown, current?: string): boolean {
  if (group === null || typeof group !== "object") return false;
  const { command, hooks } = group as { command?: unknown; hooks?: unknown };
  const commands = [...(command === undefined ? [] : [command]),
    ...(Array.isArray(hooks) ? hooks.map((handler) => (handler as { command?: unknown } | null)?.command) : [])];
  return commands.length > 0 && commands.every((value) => isOpenRigRelayCommand(value) || (current !== undefined && value === current));
}

/** Whether `next` changes nothing in `content` but OpenRig's inline activity groups (`ours`, by default any group that
 *  runs nothing but OpenRig's relay) and the `[features].hooks` flag OpenRig sets, and still parses. A config that
 *  doesn't parse is left as it is. */
function changesOnlyOpenRigActivityHooks(content: string, next: string, current?: string,
  ours: (group: unknown) => boolean = (group) => runsOnlyOpenRigRelay(group, current)): boolean {
  const rest = (text: string) => {
    const { hooks, features, ...other } = parseToml(text) as { hooks?: Record<string, unknown>; features?: Record<string, unknown> };
    const { hooks: _flag, ...otherFeatures } = features ?? {};
    const otherHooks = Object.fromEntries(Object.entries(hooks ?? {}).flatMap(([event, value]) => {
      const groups = (OPENRIG_ACTIVITY_HOOK_EVENTS as readonly string[]).includes(event) && Array.isArray(value)
        ? value.filter((group) => !ours(group)) : value;
      return Array.isArray(groups) && groups.length === 0 ? [] : [[event, groups]];
    }));
    return { ...other, ...(Object.keys(otherFeatures).length > 0 ? { features: otherFeatures } : {}),
      ...(Object.keys(otherHooks).length > 0 ? { hooks: otherHooks } : {}) };
  };
  try { return isDeepStrictEqual(rest(content), rest(next)); } catch { return false; }
}

/** P1: whether OpenRig's activity hook at `index` for this event is turned off under any key spelling in `sources`. The one
 *  recognition the activity-hook writers and the relay mirror share. */
function openRigActivityOff(state: CodexHookState, label: string, sources: readonly string[], index: number): boolean {
  return index >= 0 && sources.some((source) => state[`${source}:${label}:${index}:0`]?.enabled === false);
}

/** Whether a config document, profiles included, holds a `hooks.state` entry for exactly this key. */
function holdsHookStateKey(doc: unknown, key: string): boolean {
  return !!doc && typeof doc === "object"
    && (Object.hasOwn((doc as { hooks?: { state?: object } }).hooks?.state ?? {}, key) || Object.values(doc).some((child) => holdsHookStateKey(child, key)));
}

/** P1: remove `enabled` from one `[hooks.state."<key>"]` table, leaving its other fields (the undo of a mirror). */
function removeCodexHookEnabled(content: string, key: string): string {
  const lines = content.split("\n");
  const at = findTomlTable(lines, ["hooks", "state", key]);
  if (at < 0) return content;
  const topLevel = lineStartsAtDocumentLevel(content);
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) if (topLevel[i] && lines[i]!.trim().startsWith("[")) { end = i; break; }
  const enabledAt = lines.findIndex((line, i) => i > at && i < end && topLevel[i] && /^(?:enabled|"enabled"|'enabled')\s*=/.test(line.trim()));
  if (enabledAt >= 0) lines.splice(enabledAt, 1);
  return lines.join("\n");
}

/** Write `enabled = false` into one `[hooks.state."<key>"]` table (the trust write creates it first). */
function upsertCodexHookDisabled(content: string, key: string): string {
  const path = ["hooks", "state", key];
  const header = `[hooks.state.${JSON.stringify(key)}]`;
  const lines = content.split("\n");
  const at = findTomlTable(lines, path);
  if (at < 0) return tomlDefines(content, path) ? content : `${content.replace(/\n*$/, "")}\n\n${header}\nenabled = false\n`;
  const topLevel = lineStartsAtDocumentLevel(content);
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) if (topLevel[i] && lines[i]!.trim().startsWith("[")) { end = i; break; }
  const enabledAt = lines.findIndex((line, i) => i > at && i < end && topLevel[i]
    && /^(?:enabled|"enabled"|'enabled')\s*=/.test(line.trim()));
  if (enabledAt >= 0) lines[enabledAt] = "enabled = false";
  else lines.splice(at + 1, 0, "enabled = false");
  return lines.join("\n");
}

/** The declared tool hooks recorded for a Codex home; none when the record can't be read. */
function readToolHookRecordOrEmpty(configPath: string): ReturnType<typeof parseCodexToolHookRecord> {
  try { return parseCodexToolHookRecord(readOwnedCodexRecord(codexToolHookRecordPath(configPath))); }
  catch { return parseCodexToolHookRecord(undefined); }
}

/** With `codex -p <name>`, Codex keeps every trust and off choice in `<name>.config.toml`, keyed by config.toml's positions.
 *  OpenRig doesn't edit those files, so it leaves groups where they are when removing one would move such a choice. */
function assertNoProfileChoicesMove(configPath: string, sources: string[], events: ToolHookEventPlan[]): void {
  // From the first group that moves on, every position now holds another hook. The ones before it keep theirs.
  const moved = events.map(({ event, groups }) => ({ event, first: groups.findIndex((entry, index) => entry.from !== null && entry.from !== index) }))
    .filter(({ first }) => first >= 0);
  const home = nodePath.dirname(configPath);
  if (moved.length === 0 || !fs.existsSync(home)) return;
  for (const name of fs.readdirSync(home)) {
    if (!name.endsWith(".config.toml")) continue;
    const keys = Object.keys(codexHookStateOf(parseToml(fs.readFileSync(nodePath.join(home, name), "utf8"))));
    const moves = (key: string, prefix: string, first: number) => key.startsWith(prefix) && Number.parseInt(key.slice(prefix.length), 10) >= first;
    if (moved.some(({ event, first }) => keys.some((key) => sources.some((source) => moves(key, `${source}:${CODEX_TOOL_HOOK_LABEL[event]}:`, first))))) {
      throw new Error(`removing a hook would move the choices ${name} keeps for the ones after it`);
    }
  }
}

const DECLARED_TOOL_HOOK_COMMENT = "# OpenRig wrote this hook for a seat that declares it (codex_tool_hooks).";

/** The lines each inline `[[hooks.<event>]]` group spans: its header (with our comment above it) and the tables under it. */
function inlineHookGroupSpans(content: string, event: string): Array<{ start: number; end: number }> {
  const lines = content.split("\n");
  const topLevel = lineStartsAtDocumentLevel(content);
  const spans: Array<{ start: number; end: number }> = [];
  let open = false;
  for (const [at, line] of lines.entries()) {
    if (!topLevel[at] || !line.trim().startsWith("[")) continue;
    const list = tomlArrayTableHeaderPath(line);
    const path = list ?? tomlTableHeaderPath(line);
    if (!path) continue;
    const ofEvent = path[0] === "hooks" && path[1] === event;
    if (open && !(ofEvent && path.length > 2)) { spans.at(-1)!.end = at; open = false; }
    if (list && ofEvent && path.length === 2) {
      spans.push({ start: lines[at - 1] === DECLARED_TOOL_HOOK_COMMENT ? at - 1 : at, end: lines.length });
      open = true;
    }
  }
  // The comments and blank lines just above the next table belong to that table.
  for (const span of spans) while (span.end > span.start + 1 && topLevel[span.end - 1] && /^\s*(?:#.*)?$/.test(lines[span.end - 1]!)) span.end--;
  return spans;
}

/** `content` (parsed: `before`) with each planned event's groups, and the state of the groups that moved. Throws unless the
 *  result reads as the same document with exactly those groups. */
function writeToolHookGroups(content: string, before: { hooks?: Record<string, unknown> }, configPath: string, events: ToolHookEventPlan[]): string {
  const hooks: Record<string, unknown> = { ...before.hooks };
  let state: CodexHookState = { ...codexHookStateOf(before) };
  let text = content;
  for (const { event, groups } of events) {
    const existing = (before.hooks?.[event] ?? []) as unknown[];
    const kept = new Map(groups.flatMap((entry) => entry.from === null ? [] : [[entry.from, entry.group] as const]));
    const render = (group: unknown) => `${DECLARED_TOOL_HOOK_COMMENT}\n${stringifyToml({ hooks: { [event]: [group] } }).trim()}`;
    if (existing.some((group, index) => kept.get(index) !== group)) {
      const spans = inlineHookGroupSpans(text, event);
      if (spans.length !== existing.length) throw new Error(`hooks.${event} is written in a form OpenRig doesn't edit`);
      const lines = text.split("\n");
      for (let index = existing.length - 1; index >= 0; index--) {
        const { start, end } = spans[index]!;
        if (!kept.has(index)) lines.splice(start, end - start);
        else if (kept.get(index) !== existing[index]) lines.splice(start, end - start, render(kept.get(index)));
      }
      text = lines.join("\n");
    }
    // State past the last group belongs to a hook that is gone: a new one there must not start trusted or off because of it.
    const newIndexOf = (index: number) => {
      const to = groups.findIndex((entry) => entry.from === index);
      return to < 0 ? null : to;
    };
    for (const source of codexHookSourcePaths(configPath)) {
      const prefix = `${source}:${CODEX_TOOL_HOOK_LABEL[event]}:`;
      text = rekeyCodexHookStateText(text, prefix, newIndexOf);
      state = rekeyCodexHookState(state, prefix, newIndexOf);
    }
    for (const [index, entry] of groups.entries()) {
      if (entry.from === null) text = `${text.replace(/\n*$/, "")}${text.trim() ? "\n\n" : ""}${render(entry.group)}\n`;
      const key = `${codexHookTrustSource(configPath)}:${CODEX_TOOL_HOOK_LABEL[event]}:${index}:0`;
      if (!entry.off || state[key]?.enabled === false) continue;
      text = upsertCodexHookDisabled(text, key);
      state[key] = { ...state[key], enabled: false };
    }
    if (groups.length > 0) hooks[event] = groups.map((entry) => entry.group);
    else delete hooks[event];
  }
  const expected = { ...before, hooks: { ...hooks, state } };
  let written: unknown;
  try { written = parseToml(text); } catch { throw new Error("adding the hooks to it would not leave readable TOML"); }
  if (!sameToml(withoutEmptyHookTables(written), withoutEmptyHookTables(expected))) throw new Error("writing the hooks would change something else in it");
  return text;
}

/** The parsed `hooks.state` after an event's groups move (`newIndexOf`; null = the group left): a group's tables move with it. */
function rekeyCodexHookState(state: CodexHookState, prefix: string, newIndexOf: (index: number) => number | null): CodexHookState {
  const next: CodexHookState = {};
  for (const [key, value] of Object.entries(state)) {
    const tail = key.startsWith(prefix) ? /^(\d+):(\d+)$/.exec(key.slice(prefix.length)) : null;
    if (!tail) { next[key] = value; continue; }
    const index = newIndexOf(Number(tail[1]));
    if (index !== null) next[index === Number(tail[1]) ? key : `${prefix}${index}:${tail[2]}`] = value;
  }
  return next;
}

/** The same move on config.toml's text: rename each moved group's `[hooks.state.<key>]` header (any key spelling), and
 *  drop a removed group's table. An inline or dotted entry isn't touched; the caller compares the parsed result before writing. */
function rekeyCodexHookStateText(content: string, prefix: string, newIndexOf: (index: number) => number | null): string {
  const out: string[] = [];
  let dropping = false;
  // The comments and blank lines just above the next table (an OpenRig block marker, say) are its own, not the dropped one's.
  let above: string[] = [];
  const lines = content.split("\n");
  const root = parseTomlRoot(lines);
  for (const [at, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      if (dropping) out.push(...above);
      above = [];
      dropping = false;
      const path = tomlTableHeaderPath(trimmed);
      const key = path?.length === 3 && path[0] === "hooks" && path[1] === "state" && opensTomlTable(lines, at, root) ? path[2] : undefined;
      const tail = key?.startsWith(prefix) ? /^(\d+):(\d+)$/.exec(key.slice(prefix.length)) : null;
      if (tail) {
        const index = newIndexOf(Number(tail[1]));
        if (index === null) { dropping = true; continue; }
        if (index === Number(tail[1])) { out.push(line); continue; }
        out.push(`[hooks.state.${JSON.stringify(`${prefix}${index}:${tail[2]}`)}]`);
        continue;
      }
    }
    if (!dropping) out.push(line);
    else if (trimmed === "" || trimmed.startsWith("#")) above.push(line);
    else above = [];
  }
  if (dropping) out.push(...above);
  return out.join("\n");
}

/**
 * OPR.0.4.1.10 B3 — remove the OpenRig-managed activity-hooks sentinel block (durable disable).
 * Strips ONLY the BEGIN..END block (plus the leading blank-line separator it was appended with);
 * leaves all other content — user-owned hooks, [features], project trust — untouched. Returns the
 * input unchanged when the block is absent.
 */
function stripCodexActivityHooks(content: string, current?: string, ours?: (group: unknown) => boolean): string {
  const pattern = new RegExp(
    `\\n*${escapeRegExp(OPENRIG_ACTIVITY_HOOKS_BEGIN)}([\\s\\S]*?)${escapeRegExp(OPENRIG_ACTIVITY_HOOKS_END)}[ \\t]*\\n?`,
    "m"
  );
  if (!pattern.test(content)) return content;
  // Tables Codex printed inside the block (its rewritten `[hooks.state]`) aren't ours to remove.
  return content.replace(pattern, (_span, inner: string) => {
    const kept = keptInActivityBlock(inner, current, ours);
    return kept ? `\n\n${kept}\n` : "\n";
  });
}

/** Ensure `[features].hooks = true` (canonical key; not the deprecated codex_hooks alias). */
function upsertCodexFeaturesHooksEnabled(content: string): string {
  const lines = content.length > 0 ? content.replace(/\n*$/, "").split("\n") : [];
  const featuresIndex = lines.findIndex(isCodexFeaturesHeader);
  if (featuresIndex === -1) {
    const prefix = lines.length > 0 ? `${lines.join("\n")}\n\n` : "";
    return `${prefix}[features]\nhooks = true\n`;
  }
  let nextSectionIndex = lines.length;
  for (let i = featuresIndex + 1; i < lines.length; i++) {
    if (lines[i]!.trim().startsWith("[")) { nextSectionIndex = i; break; }
  }
  const flagIndex = lines.findIndex(
    (line, index) => index > featuresIndex && index < nextSectionIndex && /^\s*hooks\s*=/.test(line)
  );
  if (flagIndex >= 0) {
    lines[flagIndex] = "hooks = true";
  } else {
    lines.splice(featuresIndex + 1, 0, "hooks = true");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * For each line, whether it BEGINS at document level — outside every string AND
 * outside every array or inline table. At document level, TOML grammar allows
 * nothing but a table header to start with `[`, so that one bit is the whole
 * header test; anywhere else a `[` is value syntax.
 *
 * Both halves were learned the hard way, each from a silent wrong answer:
 *  - strings: `\"""` inside a multiline basic string read as the string's end,
 *    promoting the next line to a header.
 *  - nesting: a continuation row of a multi-line array (`  [1, 2],`) read as a
 *    header, so a valid fragment was split apart and refused.
 *    Depth is what separates the two, not the line's own text.
 */
function lineStartsAtDocumentLevel(content: string): boolean[] {
  const out: boolean[] = [true];
  let multiline: '"""' | "'''" | null = null;
  let depth = 0;
  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    if (multiline) {
      // A multiline BASIC string honours backslash escapes, so `\"""` is an
      // escaped quote followed by two more — NOT the closing delimiter. A
      // multiline LITERAL string ('''), by contrast, has no escapes at all.
      // Missing this read `\"""` as the string's end and promoted the next
      // line to a table header.
      if (multiline === '"""' && ch === "\\") {
        // Count an escaped newline so the line index stays aligned.
        if (content[i + 1] === "\n") out.push(false);
        i += 2;
        continue;
      }
      if (content.startsWith(multiline, i)) { multiline = null; i += 3; continue; }
      if (ch === "\n") out.push(false);
      i += 1;
      continue;
    }
    if (content.startsWith('"""', i)) { multiline = '"""'; i += 3; continue; }
    if (content.startsWith("'''", i)) { multiline = "'''"; i += 3; continue; }
    if (ch === "#") { while (i < content.length && content[i] !== "\n") i += 1; continue; }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      // Single-line strings cannot span a newline; stopping at one keeps the
      // line index honest on malformed input instead of swallowing the rest.
      while (i < content.length && content[i] !== quote && content[i] !== "\n") {
        if (quote === '"' && content[i] === "\\") i += 1;
        i += 1;
      }
      if (content[i] === quote) i += 1;
      continue;
    }
    // A header's own brackets open and close on its line, so depth is back to 0
    // by the newline; a multi-line array leaves it raised for its whole body.
    if (ch === "[" || ch === "{") { depth += 1; i += 1; continue; }
    if (ch === "]" || ch === "}") { depth = Math.max(0, depth - 1); i += 1; continue; }
    if (ch === "\n") { out.push(depth === 0); i += 1; continue; }
    i += 1;
  }
  return out;
}

/** A fragment split at its table headers: a leading preamble, then one entry per table. */
function splitAtTableHeaders(fragment: string): Array<{ header: string | null; text: string }> {
  const structural = lineStartsAtDocumentLevel(fragment);
  const blocks: Array<{ header: string | null; lines: string[] }> = [{ header: null, lines: [] }];
  fragment.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (structural[index] === true && trimmed.startsWith("[")) {
      blocks.push({ header: trimmed, lines: [line] });
      return;
    }
    blocks[blocks.length - 1]!.lines.push(line);
  });
  return blocks.map((b) => ({ header: b.header, text: b.lines.join("\n") }));
}

function parsesAsToml(candidate: string): boolean {
  try { parseToml(candidate); return true; } catch { return false; }
}

/**
 * Refuse a fragment that declares keys before its first table header.
 *
 * TOML HAS NO ROOT-REOPEN SYNTAX. The managed block is appended at the end of
 * the user's document, so once their file has opened any table there is no way
 * for appended text to bind a key at document root — the key silently joins
 * whatever table the user was last inside. This is not a limitation we can
 * engineer around inside this seam: prepending the block inverts the same bug
 * onto the managed content, and re-serializing the whole document would destroy
 * the user's comments and formatting. So the honest contract is to refuse.
 *
 * REFUSAL IS DETERMINISTIC — it never consults the user's file. A fragment
 * author cannot see user state, so a rule that depended on it would pass in
 * testing and fail in the field for reasons the author could not reproduce.
 *
 * Detected from the fragment's PREAMBLE (everything ahead of its first
 * document-level table header) rather than from the parsed object's value
 * shapes. The ruling proposed the latter; the preamble is the same intent with
 * a tighter edge, because a parsed root key holding an inline table (`x = [{a=1}]`)
 * is indistinguishable from an array-of-tables after parsing, and would slip
 * through — while it binds into the user's table exactly like any other root key.
 */
function assertFragmentOpensWithTable(fragment: string, sourcePath: string, id: string): void {
  const preamble = splitAtTableHeaders(fragment)[0];
  const declaresSomething = (preamble?.text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .some((line) => line.length > 0 && !line.startsWith("#"));
  if (!declaresSomething) return;
  throw new Error(
    `Codex config fragment '${id}' declares root-level keys before its first table header ` +
    `(${sourcePath}); appended TOML cannot bind at document root — open a table first. ` +
    `Nothing was projected and the existing config was left unchanged.`,
  );
}

/**
 * A managed fragment must be a valid TOML document on its own, checked BEFORE
 * any collision filtering. Without this, an authoring error in the fragment is
 * indistinguishable from a user collision and gets silently dropped — the
 * write then succeeds precisely because the bad input was deleted, which is the
 * opposite of what the render guard is for.
 */
function assertFragmentParsesStandalone(fragment: string, sourcePath: string, id: string): void {
  try {
    parseToml(fragment);
  } catch (err) {
    throw new Error(
      `Codex config fragment '${id}' is not valid TOML on its own (${sourcePath}); ` +
      `nothing was projected and the existing config was left unchanged. ${(err as Error).message}`,
    );
  }
}

/**
 * Drop the fragment tables that would collide with the user's own.
 *
 * THE COLLISION DECISION IS THE PARSER'S, NOT OURS. For each table the fragment
 * declares, we ask smol-toml whether the user's document still parses with that
 * table appended. A duplicate declaration is exactly what TOML rejects, so the
 * question the parser answers IS the question we need, on the arbitrary input —
 * the user's file — where a lexical guess is least defensible.
 *
 * The earlier version scanned the USER's document for header lines and compared
 * paths. That scanner mishandled a backslash-escaped delimiter inside a
 * multiline basic string, so `\"""` read as the string's end, the next line read
 * as a declared table, and a genuinely non-conflicting managed table was dropped
 * while projection reported success (reproduced). A
 * lexer over user input can be wrong in that silent direction; the parser cannot.
 *
 * The user's values are never merged, rewritten or overwritten — a colliding
 * managed table simply stands down.
 *
 * CALLERS MUST VALIDATE THE FRAGMENT STANDALONE FIRST. "Appending this block
 * makes the document unparseable" has two causes — the user owns a conflicting
 * path, or the block is malformed on its own — and this predicate cannot tell
 * them apart. Left unguarded it answered both with "collides" and DELETED an
 * invalid authored fragment, turning a resource error into a clean-looking empty
 * managed block while the receipt said projected (reproduced). `assertFragmentParsesStandalone` eliminates the second cause
 * before we get here, so a failure that survives to this point is a real
 * collision.
 *
 * Keys ahead of the fragment's first header never reach here: OPR.0.5.8.15
 * refuses that shape upstream in `assertFragmentOpensWithTable`, because an
 * appended root key cannot bind at document root and would silently join the
 * user's last table. Every block this function sees is therefore a table.
 */
function dropCollidingFragmentTables(
  fragment: string,
  userOwned: string,
): { kept: string; dropped: string[] } {
  const userParses = parsesAsToml(userOwned);
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const block of splitAtTableHeaders(fragment)) {
    const collides =
      block.header !== null &&
      userParses &&
      !parsesAsToml(`${userOwned}\n${block.text}`);
    if (collides) dropped.push(block.header!);
    else kept.push(block.text);
  }
  return {
    kept: kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n*$/, ""),
    dropped,
  };
}

/** `content`'s lines and this fragment's marker pair: the first document-level BEGIN and the first END after it. */
function fragmentMarkerPair(content: string, id: string) {
  const start = `# BEGIN OPENRIG MANAGED CODEX CONFIG FRAGMENT: ${id}`;
  const end = `# END OPENRIG MANAGED CODEX CONFIG FRAGMENT: ${id}`;
  const lines = content.split("\n");
  const topLevel = lineStartsAtDocumentLevel(content);
  const isMarker = (at: number) => topLevel[at] === true && (lines[at]!.trim() === start || lines[at]!.trim() === end);
  const begin = lines.findIndex((line, at) => isMarker(at) && line.trim() === start);
  const close = begin < 0 ? -1 : lines.findIndex((line, at) => at > begin && isMarker(at) && line.trim() === end);
  return { start, end, lines, isMarker, begin, close };
}

function upsertManagedCodexConfigFragment(content: string, id: string, fragment: string): string {
  const { start, end, lines, isMarker, begin, close } = fragmentMarkerPair(content, id);
  const inBlock = (at: number) => close >= 0 && at > begin && at < close;

  // Codex 0.164.0 prints every table it rewrites (all of `[mcp_servers]` on `codex mcp add`) after the others, and the
  // comment above the first goes with it, so a save can leave our markers apart from our tables. Outside the block, a
  // fragment table still holding exactly the fragment's values is ours where Codex left it, and our stray markers go.
  const ours = fragmentTableValues(fragment);
  const drop = new Set<number>();
  for (const section of tomlSections(content)) {
    const value = ours.get(JSON.stringify(section.path));
    if (inBlock(section.header) || value === undefined) continue;
    let stop = section.end;
    while (stop - 1 > section.header && /^\s*(?:#.*)?$/.test(lines[stop - 1]!)) stop--;
    if (!isDeepStrictEqual(tomlTableValue(lines.slice(section.header, stop).join("\n"), section.path), value)) continue;
    for (let at = section.start; at < stop; at++) if (at >= section.header || !/\S/.test(lines[at]!)) drop.add(at);
  }
  lines.forEach((_, at) => { if (isMarker(at) && !(close >= 0 && (at === begin || at === close))) drop.add(at); });
  const outside = (from: number, to: number) => lines.slice(from, to).filter((_, offset) => !drop.has(from + offset));

  if (close >= 0) {
    // Codex can print a table of its own between our markers (a new `[features]`, say): that's the person's, and it's
    // kept after the block. Our tables and array-of-tables entries inside are replaced whole.
    const inner = lines.slice(begin + 1, close);
    const roots = fragmentArrayRoots(fragment);
    const theirs = tomlSections(inner.join("\n"))
      .filter((section) => !ours.has(JSON.stringify(section.path)) && !underTomlRoot(section.path, roots))
      .map(({ start: from, end: to }) => inner.slice(from, to).join("\n")).join("\n").trim();
    const before = outside(0, begin);
    const after = outside(close + 1, lines.length);
    const { kept } = dropCollidingFragmentTables(fragment, [...before, theirs, ...after].join("\n"));
    const block = `${start}\n${kept}\n${end}${theirs ? `\n\n${theirs}` : ""}`;
    return [...before, block, ...(after.length > 0 ? after : [""])].join("\n");
  }

  const rest = outside(0, lines.length).join("\n");
  const { kept } = dropCollidingFragmentTables(fragment, rest);
  const block = `${start}\n${kept}\n${end}\n`;
  const prefix = rest.replace(/\n*$/, "");
  return prefix.length > 0 ? `${prefix}\n\n${block}` : block;
}

/** The stock config fragment OpenRig's own agents select (the MCP servers exa and context7), by its projection id. */
const STOCK_CODEX_FRAGMENT_ID = "shared:codex-default-config";
function readStockCodexFragment(): string | null {
  try { return fs.readFileSync(nodePath.resolve(import.meta.dirname, "../../specs/agents/shared/runtime/codex-config.fragment.toml"), "utf8"); }
  catch { return null; }
}

/**
 * `content` without config fragment `id`, only when its marker pair is there and each of its tables still holds exactly
 * the fragment's values, between the markers or where Codex moved it (as upsertManagedCodexConfigFragment reads them).
 * "edited" says why it stays: a table that changed, or another table between the markers. Without the markers, a table
 * like it may be the person's own, so nothing is OpenRig's to take ("absent").
 */
export function removeManagedCodexConfigFragment(content: string, id: string, fragment: string):
  { state: "absent" } | { state: "edited"; why: string } | { state: "removed"; next: string } {
  const { lines, isMarker, begin, close } = fragmentMarkerPair(content, id);
  if (begin < 0 || close < 0) return { state: "absent" };
  const ours = fragmentTableValues(fragment);
  const drop = new Set<number>();
  for (const section of tomlSections(content)) {
    const value = ours.get(JSON.stringify(section.path));
    const inside = section.header > begin && section.header < close;
    if (value === undefined) {
      if (inside) return { state: "edited", why: `[${section.path.join(".")}] sits between its markers, and it isn't OpenRig's` };
      continue;
    }
    let stop = section.end;
    while (stop - 1 > section.header && /^\s*(?:#.*)?$/.test(lines[stop - 1]!)) stop--;
    if (!isDeepStrictEqual(tomlTableValue(lines.slice(section.header, stop).join("\n"), section.path), value)) {
      return { state: "edited", why: `[${section.path.join(".")}] was changed since OpenRig wrote it, so it stays as it is` };
    }
    for (let at = section.header; at < stop; at++) drop.add(at);
  }
  lines.forEach((_, at) => { if (isMarker(at)) drop.add(at); });
  const next = `${lines.filter((_, at) => !drop.has(at)).join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").replace(/\n*$/, "")}\n`;
  // Exactly the fragment's tables leave: everything else reads the same.
  try {
    const expected = parseToml(content) as Record<string, unknown>;
    for (const key of ours.keys()) withoutTomlPath(expected, JSON.parse(key) as string[]);
    if (!sameToml(withoutEmptyTables(expected), withoutEmptyTables(parseToml(next) as Record<string, unknown>))) {
      return { state: "edited", why: "taking out its tables would change something else in the file, so it stays" };
    }
  } catch { return { state: "edited", why: "the file can't be read as TOML, so it stays" }; }
  return { state: "removed", next: next.trim() === "" ? "" : next };
}

/** A parsed document without tables left empty: a removed last entry drops its table from the text too. */
function withoutEmptyTables(node: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
      const inner = withoutEmptyTables(value as Record<string, unknown>);
      if (Object.keys(inner).length > 0) out[key] = inner;
    } else out[key] = value;
  }
  return out;
}

/** The fragment's tables by key path (JSON), each with the values it sets. A table under one of its array-of-tables
 *  roots is part of that entry, not a table of its own. */
function fragmentTableValues(fragment: string): Map<string, unknown> {
  const roots = fragmentArrayRoots(fragment);
  const values = new Map<string, unknown>();
  for (const block of splitAtTableHeaders(fragment)) {
    const path = block.header === null ? null : tomlTableHeaderPath(block.header);
    if (path && !underTomlRoot(path, roots)) values.set(JSON.stringify(path), tomlTableValue(block.text, path));
  }
  return values;
}

/** The fragment's array-of-tables roots: each `[[path]]` that isn't under another (`[[hooks.Stop]]`, whose
 *  `[[hooks.Stop.hooks]]` belong to its entry). An entry has no single path, so it's only ever recognized between our
 *  markers. */
function fragmentArrayRoots(fragment: string): string[][] {
  const roots: string[][] = [];
  for (const { header } of splitAtTableHeaders(fragment)) {
    const path = header === null ? null : tomlArrayTableHeaderPath(header);
    if (path && !underTomlRoot(path, roots)) roots.push(path);
  }
  return roots;
}

function underTomlRoot(path: string[], roots: string[][]): boolean {
  return roots.some((root) => root.length <= path.length && root.every((key, at) => path[at] === key));
}

/** The array-of-tables entries between this fragment's markers in `content`, by root (JSON): OpenRig's, whatever they
 *  now hold. */
function blockArrayEntries(content: string, id: string, roots: string[][]): Map<string, unknown[]> {
  const entries = new Map<string, unknown[]>();
  const { lines, begin, close } = fragmentMarkerPair(content, id);
  if (close < 0 || roots.length === 0) return entries;
  const inner = lines.slice(begin + 1, close);
  const text = tomlSections(inner.join("\n")).filter((section) => underTomlRoot(section.path, roots))
    .map(({ start: from, end: to }) => inner.slice(from, to).join("\n")).join("\n");
  for (const root of roots) {
    const value = tomlTableValue(text, root);
    if (Array.isArray(value)) entries.set(JSON.stringify(root), value);
  }
  return entries;
}

/** The value one table's text sets at `path`, or undefined when it doesn't parse. */
function tomlTableValue(text: string, path: string[]): unknown {
  let node: unknown;
  try { node = parseToml(text); } catch { return undefined; }
  for (const key of path) node = node !== null && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined;
  return node;
}

/** Whether `next` changes nothing in `content` but the fragment's own tables and the array-of-tables entries between
 *  its markers: the person's settings, and every table and entry Codex wrote, read the same. Both must parse. */
function changesOnlyFragmentTables(content: string, next: string, id: string, fragment: string): boolean {
  const paths = [...fragmentTableValues(fragment).keys()].map((key) => JSON.parse(key) as string[]);
  const roots = fragmentArrayRoots(fragment);
  const rest = (text: string) => {
    const root = parseToml(text) as Record<string, unknown>;
    for (const path of paths) withoutTomlPath(root, path);
    for (const [key, entries] of blockArrayEntries(text, id, roots)) withoutTomlPath(root, JSON.parse(key) as string[], entries);
    return root;
  };
  try { return isDeepStrictEqual(rest(content), rest(next)); } catch { return false; }
}

/** Delete `path` from a parsed document in place, or with `entries`, one equal entry for each from the array there; and
 *  any table that leaves empty. */
function withoutTomlPath(node: Record<string, unknown>, path: string[], entries?: unknown[]): void {
  const [key, ...more] = path;
  if (key === undefined || !Object.hasOwn(node, key)) return;
  const child = node[key];
  if (more.length === 0) {
    if (entries === undefined) { delete node[key]; return; }
    if (!Array.isArray(child)) return;
    for (const entry of entries) {
      for (let at = child.length - 1; at >= 0; at--) if (isDeepStrictEqual(child[at], entry)) { child.splice(at, 1); break; }
    }
    if (child.length === 0) delete node[key];
    return;
  }
  if (child === null || typeof child !== "object" || Array.isArray(child)) return;
  withoutTomlPath(child as Record<string, unknown>, more, entries);
  if (Object.keys(child).length === 0) delete node[key];
}

/**
 * Refuse to hand Codex a config it cannot load. Throwing here (rather than
 * writing and hoping) is what keeps a malformed render off disk entirely:
 * `project()` records the entry as failed and the existing file is untouched.
 */
function assertRendersAsLoadableToml(rendered: string, configPath: string, id: string): void {
  try {
    parseToml(rendered);
  } catch (err) {
    throw new Error(
      `Codex config projection '${id}' would write a config Codex cannot parse; ` +
      `${configPath} left unchanged. ${(err as Error).message}`,
    );
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Module-private (P1 pin — NEVER exported). The REAL Codex profile-LOAD probe:
// dynamic imports keep it lazy for production, execFn runs the real `codex -p <profile> mcp list` through
// execRuntimeProbe (utf-8, 10s bound, off the event loop). Injected as the
// adapter's default verifyProfilePreflight; tests can also exercise it with a PATH fixture.
async function defaultProfilePreflight(profile: string, selected: { cwd?: string; codexHome?: string; launchPath?: string } = {}): Promise<CodexProfileProbeResult> {
  const { verifyCodexProfileLoads } = await import("../domain/codex-profile-preflight.js");
  const execFn = (cmd: string) => execRuntimeProbe("codex.runtime.profile_preflight", cmd, {
    cwd: selected.cwd,
    ...(selected.codexHome
      ? { env: { ...process.env, CODEX_HOME: selected.codexHome, ...(selected.launchPath !== undefined ? { PATH: selected.launchPath } : {}) } }
      : {}),
  });
  return verifyCodexProfileLoads(profile, execFn, undefined, selected.codexHome, selected.cwd);
}

// Exported for unit test (B12-T): the REAL async sampling path — the anti-vacuity test drives
// this default directly (every other suite injects sync stubs) and asserts the non-blocking
// property that the pre-B12 sync implementation violated.
export async function defaultListProcesses(): Promise<CodexProcess[]> {
  return listNativeProcesses();
}

/** The default listing for a shared observation pass: a failed enumeration rejects, so the pass can retry each agent
 *  on its own instead of caching an empty table as a success. */
export async function defaultListProcessesOrThrow(): Promise<CodexProcess[]> {
  // ObservationPass owns reuse. Each new base call must start a new OS observation.
  return listNativeProcessesOrThrow({ fresh: true });
}

function findCodexDescendantPids(
  processes: Array<{ pid: number; ppid: number; command: string }>,
  parentPid: number
): number[] {
  const childrenByParent = new Map<number, Array<{ pid: number; command: string }>>();
  for (const proc of processes) {
    const siblings = childrenByParent.get(proc.ppid) ?? [];
    siblings.push({ pid: proc.pid, command: proc.command });
    childrenByParent.set(proc.ppid, siblings);
  }

  const matches: number[] = [];
  const visit = (pid: number): void => {
    for (const child of childrenByParent.get(pid) ?? []) {
      visit(child.pid);
      if (commandLooksLikeCodex(child.command)) {
        matches.push(child.pid);
      }
    }
  };

  visit(parentPid);
  return matches;
}

/** #3385: the version folders Codex keeps for openrig-core in `cacheRoot` other than `version`: none when there's no cache
 *  yet, null when the folder can't be read. */
function otherCoreVersions(cacheRoot: string, version: string): string[] | null {
  try {
    return fs.readdirSync(cacheRoot, { withFileTypes: true })
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name !== version && !entry.name.startsWith("."))
      .map((entry) => entry.name).sort();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

function realPathOf(path: string): string {
  try { return fs.realpathSync.native(nodePath.resolve(path)); } catch { return nodePath.resolve(path); }
}

/** #3385: whether a pane's own process, or any process below it, is a Codex (by its OS name, or a `codex` argv token). A
 *  zombie isn't. */
function paneCodexProcesses(rows: CodexProcess[], panePid: number): CodexProcess[] {
  const children = new Map<number, CodexProcess[]>();
  for (const row of rows) {
    const siblings = children.get(row.ppid);
    if (siblings) siblings.push(row); else children.set(row.ppid, [row]);
  }
  const seen = new Set<number>();
  const found: CodexProcess[] = [];
  const queue = rows.filter((row) => row.pid === panePid);
  while (queue.length > 0) {
    const row = queue.shift()!;
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    if (row.state !== "Z" && (row.executableName === "codex" || commandLooksLikeCodex(row.command))) found.push(row);
    queue.push(...(children.get(row.pid) ?? []));
  }
  return found;
}

/** Only the selected home leaves the transient OS capture; credentials and other environment values do not. */
export async function readRunningCodexHomes(pids: number[]): Promise<ReadonlyMap<number, string>> {
  const homes = new Map<number, string>();
  const paths = process.platform === "win32" ? nodePath.win32 : nodePath;
  for (const [pid, launch] of await readNativeProcessLaunches(pids)) {
    const nativeHome = launch.env.HOME || (process.platform === "win32" ? launch.env.USERPROFILE : undefined);
    const home = launch.env.CODEX_HOME ?? (nativeHome ? paths.join(nativeHome, ".codex") : undefined);
    if (home && paths.isAbsolute(home)) homes.set(pid, home);
  }
  return homes;
}

/** #3385: why an openrig-core install waits in a Codex home, for the runtime setup report and the start's own result. */
/** What ensureCodexCorePlugin did in a Codex home: its outcome, and the hook trust it actually wrote to that home's config. */
export interface CodexCorePluginResult {
  outcome: "installed" | "current" | "skipped" | "deferred";
  reason: string;
  /** Shipped hooks newly trusted in the config, where no choice for them was recorded. */
  hooksTrusted?: number;
  /** The trust the config records for the shipped hooks was renewed. */
  trustRenewed?: boolean;
  /** An upgrade-only pass found the vendored version already installed there, so no upgrade waits. */
  upToDate?: boolean;
}

/** The keys Codex's install of openrig-core writes: its marketplace and its plugin entry. */
function ownsCoreInstallKey(key: string[]): boolean {
  return (key[0] === "marketplaces" && key[1] === CODEX_CORE_MARKETPLACE) || (key[0] === "plugins" && key[1] === CODEX_CORE_PLUGIN_KEY);
}

/** The person's line for what a seat's launch did to OpenRig's team plugin in its Codex config: an install (and the trust
 *  it added), trust added to one already there, or a skip, naming the config and who reads it. An install already current
 *  with nothing written says nothing; a wait keeps its own words (corePluginWait). */
export function codexCorePluginNotice(result: CodexCorePluginResult, configPath: string, ownHome: boolean): string | undefined {
  const where = ownHome ? `this seat's own Codex config, ${configPath}`
    : `the Codex config at ${configPath}, which every Codex session using that Codex home reads`;
  const trust = result.hooksTrusted ? `trusted its ${result.hooksTrusted} shipped hooks there, since no choice for them was recorded`
    : result.trustRenewed ? "renewed the trust it had recorded there for its shipped hooks" : undefined;
  const plugin = `OpenRig's team plugin ${CODEX_CORE_PLUGIN_KEY}`;
  const apart = "It's the team's plugin, not the optional openrig plugin for the person's own conversation.";
  if (result.outcome === "installed") return `${plugin} was installed and enabled in ${where}${trust ? `, and OpenRig ${trust}` : ""}. ${apart}`;
  if (result.outcome === "current") return trust ? `${plugin} was already installed in ${where}; OpenRig ${trust}. ${apart}` : undefined;
  if (result.outcome === "skipped") return `${plugin} wasn't installed in ${where}: ${result.reason}.`;
  return result.reason;
}

function corePluginWait(input: { home: string; version: string; installed: string[] | null; running: string[]; unknown: string[]; unlisted?: true }): string {
  const installed = input.installed?.length ? `${CODEX_CORE_PLUGIN} ${input.installed.join(", ")}` : `the ${CODEX_CORE_PLUGIN} version installed there`;
  const parts = [`${CODEX_CORE_PLUGIN} ${input.version} waits to install in ${input.home}: replacing ${installed} under a running Codex turns off its hooks (refocus and compaction context) until that Codex restarts.`];
  if (input.running.length > 0) parts.push(`Codex seats running there: ${input.running.join(", ")}.`);
  if (input.unknown.length > 0) {
    const one = input.unknown.length === 1;
    parts.push(`Couldn't tell whether ${input.unknown.join(", ")} ${one ? "is" : "are"} running there, so ${one ? "it counts" : "they count"} as running.`);
  }
  if (input.unlisted) parts.push("OpenRig's records of its Codex seats couldn't be read, so a seat may be running there.");
  parts.push(`Until it installs, Codex seats there, new ones included, start with ${installed}.`
    + " It installs once none of them is running: rig seat restart <seat> --keep-conversation --reason \"<why>\" on the last one"
    + " installs it before that seat's Codex starts again, and rig down <rig> then rig up <rig> --existing restarts several together.");
  return parts.join(" ");
}

function commandLooksLikeCodex(command: string): boolean {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  return tokens.some((token) => {
    const unquoted = token.replace(/^['"]|['"]$/g, "");
    const base = nodePath.basename(unquoted);
    return base === "codex";
  });
}

/** The update helper's latest capture, read through a function so flow narrowing doesn't hide the helper's write. */
function helperObservation(attempt: UpdatePromptAttempt): UpdatePromptAttempt["observed"] {
  return attempt.observed;
}

function isSkippableCodexUpdatePrompt(paneContent: string): boolean {
  return hasCodexUpdateHeader(paneContent)
    && /^\s*[›>]?\s*3\. Skip until next version\s*$/m.test(paneContent);
}
