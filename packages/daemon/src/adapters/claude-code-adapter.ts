import { sentClaudeDenyInsteadOfPrompting } from "./claude-settings-transport.js";
import { readNamedSessionCommand, readNamedSessionPid } from "./session-pane-lookup.js";
import { listNamedSessionPanes } from "./session-pane-lookup.js";
import { restoreSessionUserHome } from "../domain/managed-restore-read-access.js";
import { composedSeatPermissionPolicy, continuationChoiceNotes, CONTINUATION_RULES_NOT_APPLIED, resolveContinuationModel, resumedClaudeArguments, sendsSeatPermissionPolicy, sentClaudeAutoMode, withAllowedRules, sentClaudeDeniedMcpServers, appliedClaudeDeniedMcpServers, capturedClaudeDeniedMcpServers, handwrittenClaudeDeniedMcpServers } from "../domain/claude-continuation-launch.js";
import { compactionPacketLaunchEnv, managedRestoreReadRules, sideloadOffSkillReadRules, withManagedRestoreReads, type RestoreReadPolicy } from "../domain/managed-restore-read-access.js";
import { decisionsReaderRules, operationalLaunchArgs, teamRosterEditRules, replacedTeamRosterEditRules, withAllowRules } from "./kernel-authority.js";
import { readSettingsFile, transportClaudeSettings, withClaudeSeatFolder } from "./claude-settings-transport.js";
import type { ClaudeLaunchTelemetry, ClaudeLocalSettingsCleanup } from "./claude-launch-telemetry.js";
import { claudeMcpArgs, claudeMcpLaunchEnv } from "../domain/claude-mcp.js";
import { ROLE_MCP_RESOURCE, claudeRoleMcpLaunchError, legacyClaudeMcpOptOutWarning, reconcileClaudeRoleMcp, type RoleMcpReader, type RoleMcpLaunch } from "../domain/role-mcp.js";
import { CLAUDE_PLUGIN_DIRS_ENV, claudeSideloadEnabled, claudeSideloadPolicyFile } from "../domain/claude-core-plugin-env.js";
import { claudeSeatTokenFallbackNotice } from "../domain/claude-seat-token.js";
import nodePath from "node:path";
import fs from "node:fs";
import { parseDocument } from "yaml";
import { projectedSubagentFile, unusedResourceName } from "../domain/profile-resolver.js";
import type { SeatIdentityVerdict } from "../domain/types.js";
import { createHash, randomUUID } from "node:crypto";
import type { TmuxAdapter } from "./tmux.js";
import { WRAPPED_CLAUDE_LOOKUP_REFUSAL, type SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import { claudePostureFlag, claudeClassicRendererEnvPrefix } from "./yolo-mode.js";
import type {
  RuntimeAdapter, NodeBinding, ResolvedStartupFile,
  InstalledResource, ProjectionResult, StartupDeliveryResult, ReadinessResult, ReadinessOptions,
  HarnessLaunchResult,
} from "../domain/runtime-adapter.js";
import { resolveConcreteHint } from "../domain/runtime-adapter.js";
import type { ClaudeFragmentEntry, ProjectionPlan, ProjectionEntry } from "../domain/projection-planner.js";
import { assessNativeResumeProbe, CLAUDE_PROCESS_ONLY_RESUME, claudeForkRejection, claudeResumeSignInEvidence, claudeResumeSignInMessage, claudeTrustPromptDrawing, claudeTrustPromptFocus, hasClaudeDrawnInput, noConversationFoundOwner, outputAfterStagedLaunch } from "../domain/native-resume-probe.js";
import { resumeProbeEvidence } from "../domain/native-resume-probe-evidence.js";
import { resolveReadinessTimeoutMs } from "../domain/readiness-timeout.js";
import { readWindowsConsoleProcesses } from "../domain/windows-process-facts.js";
import { latchingConsoleReader, subtreeNamesClaudeExecutable, claudeCommandSessionToken, listNativeProcesses, listNativeProcessesOrThrow, observeClaudeDelivery, observeClaudePaneProcess, observeClaudePaneRuntime, observeCodexPaneProcess, verifyClaudePaneProcess, verifyCodexPaneProcess, verifyPaneIdleShell, nativeProcessEvidence, mergeNativeProcessEvidence, type NativeProcessEvidence, type ClaudeLaunchedProcess, type NativeProcessLister } from "../domain/native-process-lineage.js";
import { isPerSeatRoleGuidance, perSeatRoleSkipWarning, DEFAULT_CLAUDE_MANAGED_BLOCK_FILE } from "../domain/managed-blocks.js";
import { writeManagedGuidanceBlock, type ManagedBlockRecords } from "../domain/managed-block-records.js";
import { claudeResumeLaunchEnv, claudeResumeLaunchPrefix, commandEnvPrefix } from "./claude-resume-launch.js";
import { shellQuote, shellWord } from "./shell-quote.js";
import { resourceDirectoryPath, resourceIdFromDirectoryName } from "../domain/resource-directory-name.js";
import { isGitMetadataPath } from "../domain/resource-file-path.js";
import { validateClaudeActivityHookDelivery, claudeActivityRelayPath, managedClaudeNodeCommand } from "../domain/claude-activity-hooks.js";
import { durableNodeExecutable } from "../domain/durable-node-executable.js";
import { isOwnedCollectorCommand, removeOwnedClaudeSettings, removeRepointedLegacyCollector, stripOwnedRelayHooks } from "../domain/claude-owned-settings.js";
import { type ClaudeJsonFragmentType } from "../domain/types.js";
import { insideMissingFolder, isFilesystemRoot } from "../domain/cwd-resolution.js";
import { claudeStrictTrustRoot } from "../domain/claude-git-trust-root.js";
import { observeClaudePermission } from "../domain/permission-drift.js";
import { claudeAutoModeForLaunch } from "../domain/claude-auto-mode.js";
import { claudeDeniedMcpServersForLaunch, keptClaudeDeniedMcpServersWarning, type AppliedClaudeDeniedMcpServers } from "../domain/claude-denied-mcp-servers.js";
import { automaticPermissionFallbackWarning, NativePermissionSupportUnavailable, unresolvedClaudePermissionModes } from "../domain/native-permission-selection.js";
import { fileStartsWithShebang, type ClaudeManagedLaunch } from "../domain/claude-managed-launch.js";
import { seatStartExecutable, type ClaudeLaunchRecord } from "../domain/claude-launch-record.js";
import type { OwnedSettingSelection } from "../domain/claude-restart-compose.js";
import { contextCollectorPath, contextUsageDirectory, providerUsageDirectory } from "../domain/telemetry-state-paths.js";
import { seatLaunchAdditionArgs, seatLaunchAdditionShellArgs } from "../domain/seat-launch-additions.js";
import type { PrepareCodexSeatFolder } from "../domain/codex-team-workspace.js";
import { recordUnchangedSeatSkillFollowing, recordSeatSkillFolderCopied, recordSeatSkillFollowing, recordSeatSkillWrite, seatPluginSkillsLossNote, seatProjectionComplete, seatSkillWriteRefusal } from "../domain/seat-skill-storage.js";

export interface ClaudeAdapterFsOps {
  readFile(path: string): string;
  /** Verbatim resource bytes. Text-only test/launch filesystems cannot project resource payloads. */
  readBytes?(path: string): Buffer;
  writeFile(path: string, content: string): void;
  /** Compare the observed target before replacing its bytes on the managed refresh path. */
  replaceFragment?(path: string, content: string, previous: string | null, cwd: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  /** Atomic when options.atomicOnly is set (see replaceFile): a staging failure throws instead of truncating the
   *  shared destination in place. Callers that pass it must tolerate the throw — the next poll retries. */
  copyFile(src: string, dest: string, options?: { atomicOnly?: boolean }): void;
  /** The size of a regular file at the path, without following a link; null for anything else (missing, a link, a
   *  device, a FIFO, a directory) or when it can't be checked. Optional: without it, compare bytes directly. */
  regularFileSize?(path: string): number | null;
  listFiles?(dirPath: string): string[];
  /** Source file permission bits (for mode-preserving projection). Optional: mode preservation is a no-op if absent. */
  statMode?(path: string): number;
  /** Apply permission bits to a file (for mode-preserving projection). Optional: no-op if absent. */
  chmod?(path: string, mode: number): void;
  /** List files in a directory (for session token capture). */
  readdir?(dirPath: string): string[];
  /** User home directory (for session file lookup). */
  homedir?: string;
  /** Whether a folder is there (cwd-resolution's folderPresent), to leave a missing seat folder uncreated. Optional: a
   *  folder reads as present if absent. */
  folderPresent?(path: string): boolean;
}

const SHELL_COMMANDS = new Set(["bash", "fish", "nu", "sh", "tmux", "zsh"]);

/** #2277: the shell's own not-found line for the launched Claude, from the last lines of a pane back at its shell: bash's
 *  `claude: command not found`, sh's `claude: not found`, zsh's `command not found: claude`, or `No such file or directory`
 *  naming exactly the launch's executable (a managed launch runs its resolved path, which can be a versioned file). */
function claudeNotFoundLine(paneContent: string, executable: string | undefined): string | null {
  return paneContent.split("\n").map((line) => line.trim()).filter(Boolean).slice(-6).reverse().find((line) => {
    if (/(?:^|[\s:])claude: (?:command )?not found$/.test(line) || /command not found: claude$/.test(line)) return true;
    const missing = missingFileOperand(line);
    return missing !== undefined && (executable ? missing === executable : missing.endsWith("/claude"));
  }) ?? null;
}

/** The path a missing-file line names, whole: `<prog>: <path>: No such file or directory` (bash, sh, env, which may quote
 *  it) or zsh's `zsh: no such file or directory: <path>`. */
function missingFileOperand(line: string): string | undefined {
  const operand = /^\S+: (?:line \d+: )?(.+): No such file or directory$/.exec(line)?.[1] ?? /^\S+: no such file or directory: (.+)$/.exec(line)?.[1];
  return operand?.replace(/^['‘]|['’]$/g, "");
}

function claudeNotFoundReason(line: string): string {
  return `the pane shows that claude wasn't found (${line}). If that line is from this launch, Claude Code may have been updating or `
    + "being reinstalled at that moment; relaunch this seat once claude is back.";
}

/** #3245: Claude Code's own startup refusal when managed settings set `disableSideloadFlags`: what it rejected, then
 *  `is disabled by your organization's managed settings (disableSideloadFlags)`. Claude's plugin troubleshooting gives that
 *  line for `--plugin-dir`, and #3245 reports it for `CLAUDE_CODE_PLUGIN_DIRS`. */
const CLAUDE_SIDELOAD_REFUSAL =
  /(?:CLAUDE_CODE_PLUGIN_DIRS|--plugin-dir|--plugin-url|--agents|--mcp-config) is disabled by your organi[sz]ation['’]s managed settings \(disableSideloadFlags\)/;

/** The refusal itself, from the last lines of a pane back at its shell; only the refusal is quoted, not the rest of its line.
 *  A settings file or a sentence that merely names the setting doesn't count. */
function claudeSideloadRefusalLine(paneContent: string): string | null {
  for (const line of paneContent.split("\n").map((l) => l.trim()).filter(Boolean).slice(-6).reverse()) {
    const refusal = CLAUDE_SIDELOAD_REFUSAL.exec(line)?.[0];
    if (refusal) return refusal;
  }
  return null;
}

/** Whether a plain capture may hold a refusal, even one wrapped mid-word; only then is a joined capture read. */
const mayShowSideloadRefusal = (paneContent: string): boolean => paneContent.replace(/\n/g, "").includes("disableSideloadFlags");

function claudeSideloadRefusalReason(line: string, policyFile: string | undefined, sideload: boolean | undefined): string {
  return `the pane shows Claude Code's refusal (${line}). If that line is from this launch, Claude Code's managed settings turn on `
    + "disableSideloadFlags, which rejects the plugin folders (CLAUDE_CODE_PLUGIN_DIRS) and launch flags OpenRig uses to load "
    + "this seat's skills and plugins, so this seat can't start while that setting applies."
    + (policyFile ? ` ${claudeSideloadSuggestion(policyFile, sideload)}` : "");
}

/** #3245: only with the policy file as evidence (claudeSideloadPolicyFile), what a person can choose; nothing is changed. */
function claudeSideloadSuggestion(policyFile: string, sideload: boolean | undefined): string {
  // As the launch applied it; a readiness check given no launch's value reads the setting as it is now.
  return sideload ?? claudeSideloadEnabled()
    ? `${policyFile} sets disableSideloadFlags. To start Claude seats under it, run \`rig config set launch.claude_sideload false\` `
      + "and relaunch: seats then start without OpenRig's plugin folders, get their skills as a list to read, and each launch "
      + "names what they don't get (such as openrig-core's refocus and compaction-restore hooks)."
    : `${policyFile} sets disableSideloadFlags, and launch.claude_sideload is already off, so OpenRig passed no plugin folders: `
      + "the refused variable or flag came from this seat's terminal environment or its launch command.";
}

/** #3746: the wrapped classic launch's refusal when `claude` in the pane's shell is a function or alias, from the last lines
 *  of a pane back at its shell. Read from a joined capture where needed, so a wrapped line stays whole. */
const WRAPPED_LOOKUP_REFUSALS = [WRAPPED_CLAUDE_LOOKUP_REFUSAL("function"), WRAPPED_CLAUDE_LOOKUP_REFUSAL("alias")];
const mayShowWrappedLookupRefusal = (paneContent: string): boolean => paneContent.replace(/\n/g, "").includes("a launch_wrapper needs claude");
function claudeWrappedLookupLine(paneContent: string): string | null {
  return paneContent.split("\n").map((line) => line.trim()).filter(Boolean).slice(-6).reverse()
    .find((line) => WRAPPED_LOOKUP_REFUSALS.includes(line)) ?? null;
}

function claudeWrappedLookupReason(line: string): string {
  const kind = line.includes("shell alias") ? "alias" : "function";
  return `the pane shows OpenRig's launch refusal (${line}) A launch_wrapper starts Claude's executable file, and OpenRig doesn't `
    + `look past a shell ${kind} named claude, which may set this seat's account, endpoint or hooks. Make claude an executable file `
    + `on PATH (for example a script that applies the same settings and then execs Claude), or remove the ${kind} from the shell `
    + "OpenRig's panes start, then relaunch this seat.";
}

export type SharedLegacyCollectorCheck = (cwd: string, path: string, nodeId?: string, projectLaunch?: { paneSession?: string }) => boolean;

type ClaudeLaunch = { binding: NodeBinding; token: string; inPlace?: boolean; committedFork?: boolean; shellInvocation?: string;
  executable?: string; selectedScript?: string; scriptLaunch?: boolean; evidence?: NativeProcessEvidence; process?: ClaudeLaunchedProcess };

function launchMatchesBinding(launch: ClaudeLaunch, binding: NodeBinding): boolean {
  return launch.binding.id === binding.id && launch.binding.tmuxPane === binding.tmuxPane
    && launch.binding.tmuxSession === binding.tmuxSession
    && launch.binding.launchGeneration === binding.launchGeneration;
}

/**
 * Claude Code runtime adapter. Projects resources to .claude/ targets
 * and delivers startup files via guidance merge, skill install, or tmux send-text.
 */
export class ClaudeCodeAdapter implements RuntimeAdapter {
  readonly runtime = "claude-code";
  private tmux: TmuxAdapter;
  private seatLaunchEnvironment?: SeatLaunchEnvironment;
  private roleMcp?: RoleMcpReader;
  private fs: ClaudeAdapterFsOps;
  private sessionIdFactory: () => string;
  private sleep: (ms: number) => Promise<void>;
  private stateDir: string | null;
  private seatStartPath: ((nodeId: string) => ClaudeLaunchRecord | null) | null;
  private restoreReadPolicy: (() => RestoreReadPolicy | null) | null;
  private sideloadOffReads: ((nodeId: string) => { files: string[]; trees: string[] }) | null;
  private prepareSeatFolder?: PrepareCodexSeatFolder;
  private hookBridgeLaunch: ((nodeId: string, executable?: string, opts?: { preview?: boolean }) => boolean | Promise<boolean>) | null;
  private remoteControlLaunch: ((nodeId: string) => boolean | null) | null;
  private launchTelemetry?: ClaudeLaunchTelemetry;
  private collectorAssetPath: string | null;
  private isSharedLegacyCollector: SharedLegacyCollectorCheck;
  private nodeExecutable: string;
  private autoDriveProviderPrompts: boolean;
  private listProcesses?: NativeProcessLister;
  private readinessTimeoutMs?: number;
  private autoLaunches = new Map<string, ClaudeLaunch>();
  private stagedForkLaunches = new Map<string, ClaudeLaunch>();
  readonly claudeManagedLaunch?: ClaudeManagedLaunch;
  private activityRelayPath: string | null;
  private claudeHooksManifestPath: string | null;
  /** P20 — called after a projected file is written to a target, so the manifest
   *  records what we last wrote (→ operator-vs-stale discrimination). No-op by default. */
  private recordProjection: (targetPath: string, content: string) => void;
  private readProjectionHash: (targetPath: string) => string | null;
  /** #2456: OpenRig's record of what it last wrote in each managed guidance block (startup wires the daemon's). */
  private managedBlockRecords: ManagedBlockRecords | undefined;

  constructor(deps: {
    tmux: TmuxAdapter;
    seatLaunchEnvironment?: SeatLaunchEnvironment;
    roleMcp?: RoleMcpReader;
    fsOps: ClaudeAdapterFsOps;
    sessionIdFactory?: () => string;
    sleep?: (ms: number) => Promise<void>;
    stateDir?: string;
    /** The seat's most recent Claude launch record, so a launch that names no executable starts through the same path. */
    seatStartPath?: (nodeId: string) => ClaudeLaunchRecord | null;
    /** The compaction settings the restore reads from, so the launch grants those files too. */
    restoreReadPolicy?: () => RestoreReadPolicy | null;
    /** #3245: what a seat with launch.claude_sideload off reads by path, granted with the restore reads. */
    sideloadOffReads?: (nodeId: string) => { files: string[]; trees: string[] };
    /** The same canonical own-folder preparation used by Codex; never the topology parent or a sibling. */
    prepareSeatFolder?: PrepareCodexSeatFolder;
    /** Slice 13: whether this launch adds a seat's hook bridge (opted in, on a Claude with asyncRewake), read at each
     *  launch; absent, no launch adds it. */
    hookBridgeLaunch?: (nodeId: string, executable?: string, opts?: { preview?: boolean }) => boolean | Promise<boolean>;
    /** #3871: the seat's Remote Control choice, read at each launch; null when the spec doesn't set it. */
    remoteControlLaunch?: (nodeId: string) => boolean | null;
    launchTelemetry?: ClaudeLaunchTelemetry;
    collectorAssetPath?: string;
    /** Whether another Claude seat's cwd still reaches this legacy file; startup supplies the seat inventory. */
    isSharedLegacyCollector?: SharedLegacyCollectorCheck;
    /** Interpreter used to write generated Claude commands; defaults to this daemon runtime. */
    nodeExecutable?: string;
    autoDriveProviderPrompts?: boolean;
    listProcesses?: NativeProcessLister;
    /** Bound on a slow resume's wait, from the launch (default: runtime.readiness_timeout_seconds). */
    readinessTimeoutMs?: number;
    claudeManagedLaunch?: ClaudeManagedLaunch;
    /** DI source of the activity-relay.cjs asset (parity with the Codex adapter). */
    activityRelayPath?: string;
    /** DI source of the canonical claude.json hooks manifest — the event vocabulary
     *  is derived (filtered to relay events) from it, not a parallel constant. */
    claudeHooksManifestPath?: string;
    /** P20 — record-at-apply hook (startup wires it to the projection manifest store).
     *  Absent → no-op (the manifest stays empty → discrimination safe-degrades to P17). */
    recordProjection?: (targetPath: string, content: string) => void;
    readProjectionHash?: (targetPath: string) => string | null;
    /** #2456: with it, every guidance block this adapter writes is checked against the record and recorded; absent, the
     *  plain merge, as before. */
    managedBlockRecords?: ManagedBlockRecords;
  }) {
    this.tmux = deps.tmux;
    this.seatLaunchEnvironment = deps.seatLaunchEnvironment;
    this.roleMcp = deps.roleMcp;
    this.fs = deps.fsOps;
    this.sessionIdFactory = deps.sessionIdFactory ?? randomUUID;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.stateDir = deps.stateDir ?? null;
    this.seatStartPath = deps.seatStartPath ?? null;
    this.restoreReadPolicy = deps.restoreReadPolicy ?? null;
    this.sideloadOffReads = deps.sideloadOffReads ?? null;
    this.prepareSeatFolder = deps.prepareSeatFolder;
    this.hookBridgeLaunch = deps.hookBridgeLaunch ?? null;
    this.remoteControlLaunch = deps.remoteControlLaunch ?? null;
    this.launchTelemetry = deps.launchTelemetry;
    this.collectorAssetPath = deps.collectorAssetPath ?? null;
    this.isSharedLegacyCollector = deps.isSharedLegacyCollector ?? (() => false);
    this.nodeExecutable = deps.nodeExecutable ?? durableNodeExecutable();
    this.autoDriveProviderPrompts = deps.autoDriveProviderPrompts ?? false;
    this.listProcesses = deps.listProcesses;
    this.readinessTimeoutMs = deps.readinessTimeoutMs;
    this.claudeManagedLaunch = deps.claudeManagedLaunch;
    this.activityRelayPath = deps.activityRelayPath ?? null;
    this.claudeHooksManifestPath = deps.claudeHooksManifestPath ?? null;
    this.recordProjection = deps.recordProjection ?? (() => {});
    this.readProjectionHash = deps.readProjectionHash ?? (() => null);
    this.managedBlockRecords = deps.managedBlockRecords;
  }

  async listInstalled(binding: NodeBinding): Promise<InstalledResource[]> {
    const results: InstalledResource[] = [];
    const skillsDir = binding.seatSkillsRoot ?? nodePath.join(binding.cwd, ".claude", "skills");
    if (this.fs.exists(skillsDir) && this.fs.listFiles) {
      for (const file of new Set(this.fs.listFiles(skillsDir).map(file => file.split(/[\\/]/)[0]!))) {
        results.push({ effectiveId: resourceIdFromDirectoryName(file), category: "skill", installedPath: nodePath.join(skillsDir, file) });
      }
    }
    return results;
  }

  async project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult> {
    const projected: string[] = [];
    const warnings: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ effectiveId: string; error: string }> = [];
    const subagentContents = this.distinctSubagentNames(plan.entries, warnings);
    for (const entry of plan.entries) {
      if (entry.category === "runtime_resource" && entry.resourceType === ROLE_MCP_RESOURCE) {
        // The native launch reads this selection; never merge it into a shared cwd/account.
        skipped.push(entry.effectiveId);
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
        const didProject = this.projectEntry(entry, binding, warnings, plan.skipUnavailableClaudeFragmentSources, subagentContents.get(entry));
        if (didProject) {
          projected.push(entry.effectiveId);
        } else {
          skipped.push(entry.effectiveId);
        }
      } catch (err) {
        failed.push({ effectiveId: entry.effectiveId, error: (err as Error).message });
      }
    }
    // Activity-hook reconciliation is driven from this ALWAYS-RUN seam (not a
    // per-entry projection): a profile that REMOVES the resource emits no entry,
    // so the strip/disable branch must fire off the plan's ABSENCE — not off an
    // entry — for durable disable to be production-reachable. Exactly one call.
    const activityEntries = plan.entries.filter(
      (e) => e.category === "runtime_resource" && e.resourceType === "claude_activity_hooks",
    );
    let activityOutcome: ActivityHookOutcome = { changed: false, delivered: false, sourceMissing: false, manifestUnavailable: false, settingsUnparseable: false };
    try {
      if (this.launchTelemetry) {
        if (activityEntries.length > 0) {
          const delivery = validateClaudeActivityHookDelivery(this.fs, this.activityRelayPath, this.claudeHooksManifestPath);
          if (delivery.deliverable) this.stageActivityRelay(claudeActivityRelayPath(this.stateDir ?? undefined));
          activityOutcome.delivered = delivery.deliverable;
        }
      } else activityOutcome = this.reconcileClaudeActivityHooks(binding.cwd, activityEntries.length > 0);
    } catch (err) {
      // #226: delivery at '/' is still attempted (it works where '/' is writable); when it fails there, say why.
      // A binding without a cwd (startup bootstraps the stored node's selection) gets the plain warning.
      const atRoot = binding.cwd && isFilesystemRoot(binding.cwd)
        ? ` (cwd '${binding.cwd}' resolves to the filesystem root, not a project workspace)`
        : "";
      console.error(`[openrig] claude activity-hook reconcile warning${atRoot}: ${(err as Error).message}`);
      activityOutcome = { changed: false, delivered: false, sourceMissing: false, manifestUnavailable: false, settingsUnparseable: false };
    }
    // Never claim a resource as PROJECTED when delivery could not happen (missing
    // relay source or a fail-closed malformed settings file): demote to skipped so
    // no false projected claim + no dangling hooks are reported as success.
    if (activityEntries.length > 0 && !activityOutcome.delivered) {
      if (activityOutcome.folderMissing) {
        for (const e of activityEntries) warnings.push(`${e.effectiveId}: not written, because ${binding.cwd} doesn't exist on this machine`);
      }
      for (const e of activityEntries) {
        const idx = projected.indexOf(e.effectiveId);
        if (idx >= 0) projected.splice(idx, 1);
        if (!skipped.includes(e.effectiveId)) skipped.push(e.effectiveId);
      }
    }

    return { projected, skipped, failed, ...(warnings.length ? { warnings } : {}) };
  }

  /** Stage every fragment for a target before writing it once. A source that fails must not leave a partial merge. */
  refreshRuntimeFragments(entries: ClaudeFragmentEntry[], binding: NodeBinding): ProjectionResult {
    const projected: string[] = [];
    const skipped: string[] = [];
    const warnings: string[] = [];
    for (const type of ["claude_mcp_fragment", "claude_settings_fragment"] as const) {
      const group = entries.filter(entry => entry.resourceType === type);
      if (group.length === 0) continue;
      const ids = group.map(entry => entry.effectiveId);
      const target = claudeFragmentTarget(binding.cwd, type);
      const keep = (why: string, nextStep = "") => {
        skipped.push(...ids);
        warnings.push(`Claude fragments ${ids.join(", ")} were skipped for ${target}: ${why}. The file was left intact.${nextStep}`);
      };
      if (insideMissingFolder(target, binding.cwd, this.folderPresent)) {
        keep("the seat's working folder is missing");
        continue;
      }
      let fragments: Record<string, unknown>[];
      try {
        fragments = group.map(entry => this.readJsonObjectStrict(entry.absolutePath));
      } catch {
        keep("a source was not a readable JSON object");
        continue;
      }
      let previous: string | null;
      let existing: Record<string, unknown>;
      try {
        previous = this.fs.exists(target) ? this.fs.readFile(target) : null;
        const parsed: unknown = previous?.trim() ? JSON.parse(previous) : {};
        if (!isPlainObject(parsed)) throw new Error("Invalid target");
        existing = parsed;
      } catch {
        keep("the target was not a readable JSON object");
        continue;
      }
      const merged = fragments.reduce(mergeJsonObjects, existing);
      const before = fragmentRecordContent(type, existing);
      const after = fragmentRecordContent(type, merged);
      if (previous !== null && before === after) {
        projected.push(...ids);
        continue;
      }
      let lastHash: string | null;
      try {
        lastHash = this.readProjectionHash(target);
      } catch {
        keep("the last projection record couldn't be read");
        continue;
      }
      const edited = lastHash !== null && (previous === null || lastHash !== hashContent(before));
      if (edited) {
        keep("local edits differ from the last OpenRig projection");
        continue;
      }
      if (lastHash === null && !keepsExistingJson(existing, merged)) {
        keep("OpenRig has no write record and the refresh would replace existing values",
          " Review the target and source. To apply the spec values, start the seat fresh.");
        continue;
      }
      try {
        if (previous === null) this.fs.mkdirp(nodePath.dirname(target));
        const content = JSON.stringify(merged, null, 2);
        if (this.fs.replaceFragment) this.fs.replaceFragment(target, content, previous, binding.cwd);
        else {
          if (previous !== null && this.hasReadOnlyMode(target)) throw new ReadOnlyFragmentTargetError("EACCES", target);
          this.fs.writeFile(target, content);
        }
      } catch (error) {
        const readOnly = previous !== null && (
          error instanceof ReadOnlyFragmentTargetError
          || (!this.fs.replaceFragment && isReadOnlyFileError(error))
        );
        keep(readOnly ? "it is read-only" : "the replacement file couldn't be written safely");
        continue;
      }
      projected.push(...ids);
      this.recordFragmentProjection(target, after, warnings);
    }
    return { projected, skipped, failed: [], ...(warnings.length ? { warnings } : {}) };
  }

  async deliverStartup(files: ResolvedStartupFile[], binding: NodeBinding, sendInteractiveText?: (text: string) => Promise<void>): Promise<StartupDeliveryResult> {
    try { this.ensureManagedBootstrap(binding); } catch (err) {
      console.error(`[openrig] claude bootstrap warning: ${(err as Error).message}`);
    }

    // Best-effort: provision context collector for managed Claude sessions
    try { if (!this.launchTelemetry) this.ensureContextCollector(binding); } catch (err) {
      // Log but don't fail — collector provisioning is best-effort
      console.error(`[openrig] context collector provisioning warning: ${(err as Error).message}`);
    }

    const warnings: string[] = [];
    let delivered = 0;
    const failed: Array<{ path: string; error: string }> = [];

    for (const file of files) {
      try {
        const content = this.fs.readFile(file.absolutePath);
        const hint = file.deliveryHint === "auto" ? this.detectDeliveryHint(file.path, content, file.orientation) : file.deliveryHint;

        switch (hint) {
          case "guidance_merge": {
            const targetPath = nodePath.join(binding.cwd, binding.claudeManagedBlockFile ?? DEFAULT_CLAUDE_MANAGED_BLOCK_FILE);
            // A seat folder this machine doesn't have isn't recreated to hold it (insideMissingFolder).
            if (insideMissingFolder(targetPath, binding.cwd, this.folderPresent)) { warnings.push(`${file.path}: not written, because ${binding.cwd} doesn't exist on this machine`); continue; }
            const merged = this.mergeGuidance(targetPath, file.path, content, warnings);
            if (!merged) continue; // rig-role skip: do not count as delivered
            break;
          }
          case "skill_install": {
            const targetDir = nodePath.join(binding.seatSkillsRoot ?? nodePath.join(binding.cwd, ".claude", "skills"), nodePath.basename(nodePath.dirname(file.absolutePath)));
            const skillTarget = nodePath.join(targetDir, nodePath.basename(file.path));
            // OPR.0.7.0.13: never write through a link out of the seat's storage.
            const refusal = binding.seatSkillsRoot ? binding.seatSkillsRefused ?? seatSkillWriteRefusal(binding.seatSkillsRoot, skillTarget) : undefined;
            if (refusal) { warnings.push(`skill_install: ${refusal}`); continue; }
            if (insideMissingFolder(targetDir, binding.cwd, this.folderPresent)) { warnings.push(`${file.path}: not written, because ${binding.cwd} doesn't exist on this machine`); continue; }
            this.fs.mkdirp(targetDir);
            this.fs.writeFile(skillTarget, content);
            if (binding.seatSkillsRoot) recordSeatSkillWrite(binding.seatSkillsRoot, skillTarget, file.absolutePath, content);
            // P20 — record what we just wrote so the next projection can tell a
            // stale re-projection (safe overwrite) from an operator edit (protect).
            this.recordProjection(skillTarget, content);
            break;
          }
          case "send_text": {
            if (binding.tmuxSession) {
              if (sendInteractiveText) {
                await sendInteractiveText(content);
                break;
              }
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

    return { delivered, failed, ...(warnings.length ? { warnings } : {}) };
  }

  async launchHarness(
    binding: NodeBinding,
    opts: { name: string; resumeToken?: string; forkSource?: import("../domain/runtime-adapter.js").ForkSource; inPlace?: boolean; beforeNativeDispatch?: () => boolean; observeClaudeReopen?: boolean },
  ): Promise<HarnessLaunchResult> {
    binding = { ...binding };
    const roleMcp = this.roleMcp?.(binding.nodeId, "claude-code", binding.roleMcpEntries) ?? { args: [], warnings: [] };
    const mcpError = !binding.claudeMcp && claudeRoleMcpLaunchError(roleMcp.args);
    if (mcpError) return { ok: false, error: mcpError };
    // #4488: a launch that names no executable starts through the seat's own recorded start path, so a move back, a
    // permission-mode change or a fresh relaunch runs the same Claude, through the same wrapper, as the seat's last launch.
    // With no usable record a seat keeps its route's lookup: a managed launch on OpenRig's PATH, a classic one in the pane's
    // shell. A recorded shell alias or function only that shell can run: a classic launch looks it up there again.
    let startPathWarning: string | undefined;
    if (!binding.claudeExecutable) {
      let recorded: ClaudeLaunchRecord | null = null;
      try { recorded = this.seatStartPath?.(binding.nodeId) ?? null; } catch { recorded = null; }
      // The launcher is resolved now, at this launch, as the kept pane's and the managed launch's are: an update the
      // installation made since (its launcher repointed) is the Claude that starts, and the record names both.
      const selected = seatStartExecutable(recorded);
      if (selected) {
        binding.claudeExecutable = selected.executable;
        if (selected.script) binding.claudeScript = selected.script;
        binding.claudeLauncher = { path: selected.launcher, how: "the seat's recorded start path, reused", reconstructed: false };
      } else if ((recorded?.paneShell === "alias" || recorded?.paneShell === "function") && binding.permissionMode !== undefined) {
        startPathWarning = `This seat's \`claude\` is a shell ${recorded.paneShell} in its pane, which a launch with a permission mode can't run; it started the \`claude\` on OpenRig's PATH instead.`;
      }
    }
    if (binding.accountHome !== undefined && (!this.claudeManagedLaunch || !this.seatLaunchEnvironment)) {
      return { ok: false, error: "Isolated account-home launch support is unavailable; no agent started." };
    }
    const accountHome = binding.accountHome !== undefined ? binding.accountHome : this.claudeManagedLaunch?.accountHome?.(binding.nodeId);
    if (accountHome) {
      try { this.claudeManagedLaunch!.assertAccountHome(binding.nodeId, accountHome, binding.accountHome ? binding.accountToken ?? null : undefined); }
      catch (error) { return { ok: false, error: (error as Error).message }; }
    }
    const launches = this.launchRecords(binding);
    launches.delete(binding.nodeId);
    opts = { ...opts, ...(opts.forkSource ? { forkSource: { ...opts.forkSource } } : {}) };
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session bound — cannot launch Claude Code harness" };
    }

    if (opts.resumeToken && opts.forkSource) {
      return { ok: false, error: "resumeToken and forkSource are mutually exclusive — pick one" };
    }

    // OPR.0.4.8.2: the acceptEdits floor by default; YOLO (opt-in) swaps in the full-bypass flag.
    // The SAME decision (claudePostureFlag) is used on the restore path (claude-resume.ts).
    // OPR.0.4.8.3 Seam B: a per-seat resolved policy posture (binding.launchPosture) overrides env.
    const defaultWarnings: string[] = [];
    let managed: Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>> | undefined;
    if (binding.permissionMode !== undefined) {
      try {
        if (!this.claudeManagedLaunch) await unresolvedClaudePermissionModes();
        // Settings composition shares bootstrap/prepare's stored-node cwd when the binding omits it.
        if (binding.cwd === undefined) binding.cwd = this.claudeManagedLaunch!.boundCwd(binding.nodeId);
        managed = await this.claudeManagedLaunch!.prepare({ nodeId: binding.nodeId, cwd: binding.cwd,
          ...(binding.claudeExecutable ? { executable: binding.claudeExecutable } : {}),
          ...(binding.claudeScript ? { script: binding.claudeScript } : {}),
          ...(binding.claudeLaunch?.configDir !== undefined ? { continuationConfigDir: binding.claudeLaunch.configDir } : {}),
          ...(binding.launchWrapper?.length ? { launchWrapper: binding.launchWrapper } : {}),
          session: binding.tmuxSession, pane: binding.tmuxPane, generation: binding.launchGeneration,
          ...(binding.claudeSideload !== undefined ? { claudeSideload: binding.claudeSideload } : {}),
          ...(binding.accountHome !== undefined ? { accountHome: binding.accountHome, accountToken: binding.accountHome === null ? binding.accountToken : binding.accountToken ?? null } : {}),
          ...(opts.forkSource && binding.claudeForkFrom ? { claudeForkFrom: binding.claudeForkFrom } : {}),
          ...(binding.runtimeSwitchFrom ? { runtimeSwitch: { fromRuntime: binding.runtimeSwitchFrom.runtime, session: binding.runtimeSwitchFrom.session,
            pane: binding.runtimeSwitchFrom.pane, generation: binding.runtimeSwitchFrom.generation } } : {}) }, binding.permissionMode);
      } catch (error) {
        const warning = automaticPermissionFallbackWarning(error, binding.permissionMode, binding.automaticPermissionFallback);
        if (!warning) return { ok: false, error: (error as Error).message };
        Object.assign(binding, binding.automaticPermissionFallback, { permissionMode: undefined });
        defaultWarnings.push(warning);
      }
    }
    // #2341 / #2985: the frozen executable the launch runs, so a later proof of it (the handover recovery) proves it as
    // readiness does; a fork launch included. A classic launch runs the seat's configured executable when it has one
    // (#3751): the verified continuation launch path (claudeContinuationExecutable). That path can be a `#!` wrapper (one
    // that keeps argv[0]); it's then recorded as a script, and its Claude is proved as a managed script launch's is, so a
    // wrapper never makes readiness worse than recording nothing did.
    const recordedExecutable = managed?.executable ?? binding.claudeExecutable ?? undefined;
    const recordedIsScript = managed ? managed.executableIsScript === true : !!recordedExecutable && fileStartsWithShebang(recordedExecutable);
    // A Node-run Claude (Windows npm): the script Node runs. Every record of this launch carries it, so a later proof
    // looks for Node running that script, and the launch's record names Claude's file rather than Node.
    const recordedScript = managed?.selectedScript ?? binding.claudeScript ?? undefined;
    // #3766: the installation's launcher, for the launch's record: the `claude` the managed launch found on its PATH, or a
    // kept pane's launcher carried forward. A kept pane's executable alone is a resolved file, never a launcher.
    const launcher = binding.claudeLauncher
      ? { launcher: binding.claudeLauncher.path, launcherHow: binding.claudeLauncher.how, ...(binding.claudeLauncher.reconstructed ? { launcherReconstructed: true } : {}) }
      : managed?.launcher ? { launcher: managed.launcher } : {};
    const launchedExecutable = recordedExecutable
      ? { launchedExecutable: { path: recordedExecutable, isScript: recordedIsScript, ...(recordedScript ? { script: recordedScript } : {}), ...launcher } } : {};
    let wrapperPrefix = "";
    if (!managed && binding.claudeExecutable && binding.launchWrapper?.length) {
      if (!this.seatLaunchEnvironment) return { ok: false, error: "launch_wrapper support unavailable; no agent started." };
      try { wrapperPrefix = this.seatLaunchEnvironment.resolveLaunchWrapper(binding.launchWrapper).map(shellQuote).join(" ") + " "; }
      catch { return { ok: false, error: "launch_wrapper unavailable; no agent started." }; }
    }
    // #4488: a classic launch that types `claude` has its pane shell write what that lookup found, so the launch's
    // record names the start path the shell used (a wrapper or shim it found first included), not `claude` on Claude's PATH.
    let classicLookupFile: string | undefined;
    if (!managed && !binding.claudeExecutable && this.stateDir) {
      classicLookupFile = nodePath.join(this.stateDir, "run", "claude-lookup", `${binding.nodeId}-${binding.launchGeneration ?? randomUUID()}`);
      try { fs.mkdirSync(nodePath.dirname(classicLookupFile), { recursive: true }); fs.rmSync(classicLookupFile, { force: true }); }
      catch { classicLookupFile = undefined; }
    }
    const lookupResult = classicLookupFile ? { classicLookupFile } : {};
    const claudeCommand = binding.claudeExecutable ? `exec ${wrapperPrefix}${shellQuote(binding.claudeExecutable)}${binding.claudeScript ? ` ${shellQuote(binding.claudeScript)}` : ""}` : "claude";
    // A seat's own subscription token: the managed launch carries it; the classic launch gets its step in the staged
    // subshell. Subscription-token fallback is reported; an unusable API key refuses the launch.
    let seatToken: ReturnType<ClaudeManagedLaunch["seatTokenLaunch"]> = null;
    if (!managed) {
      try {
        seatToken = this.claudeManagedLaunch?.seatTokenLaunch?.(binding.nodeId,
          binding.accountHome !== undefined ? { accountHome: binding.accountHome, ref: binding.accountHome === null ? binding.accountToken : binding.accountToken ?? null, required: !!binding.accountHome } : {}) ?? null;
      } catch (error) { return { ok: false, error: (error as Error).message }; }
    }
    // The start-path warning is the managed launch's: when an automatic default falls back to a classic launch, the pane's
    // shell runs its own alias or function after all.
    const tokenWarnings: string[] = [...defaultWarnings, ...(managed?.warnings ?? seatToken?.warnings ?? []), ...(startPathWarning && managed ? [startPathWarning] : [])];
    if (seatToken) tokenWarnings.push(...(await this.claudeManagedLaunch?.tokenPrecedenceWarnings?.(binding.nodeId, seatToken.ref) ?? []));
    const session = binding.tmuxSession;
    const assertSelected = opts.beforeNativeDispatch ? () => {
      if (!opts.beforeNativeDispatch!()) throw new Error("Selected history changed before Claude input");
    } : undefined;
    const beforeManagedInput = opts.beforeNativeDispatch ? () => { assertSelected?.(); managed?.assertCurrent?.(); } : managed?.assertCurrent;
    const sendClassic = async (cmd: string, onInvocation?: (invocation: string) => void) => {
      if (!this.seatLaunchEnvironment) {
        if (binding.launchWrapper?.length) return { ok: false as const, message: "launch_wrapper support unavailable; no agent started." };
        if (seatToken?.ref.kind === "api-key") return { ok: false as const, code: "api_key_unavailable", message: "This launch cannot apply the selected API key; no Claude process started." };
        if (seatToken) tokenWarnings.push(this.claudeManagedLaunch?.tokenNotApplied?.(binding.nodeId, seatToken.ref, "this launch path can't run the token step") ?? claudeSeatTokenFallbackNotice(seatToken.ref, "this launch path can't run the token step"));
        if (opts.beforeNativeDispatch && !opts.beforeNativeDispatch()) return { ok: false as const, code: "selection_changed", message: "Selected history changed before Claude input" };
        return assertSelected ? this.tmux.sendText(session, cmd, assertSelected) : this.tmux.sendText(session, cmd);
      }
      const omitted: { reason?: string } = {};
      const staged = await this.seatLaunchEnvironment.command(session, cmd, { nodeId: binding.nodeId, generation: binding.launchGeneration,
        runtime: this.runtime, ...(binding.accountHome !== undefined ? { accountHome: binding.accountHome } : {}),
        ...(binding.launchWrapper?.length ? { launchWrapper: binding.launchWrapper } : {}), ...(binding.claudeExecutable && binding.launchWrapper?.length ? { claudeShellLookup: false as const } : {}),
        ...(classicLookupFile ? { claudeLookupFile: classicLookupFile } : {}),
        ...(seatToken ? { claudeTokenStep: seatToken.step, onClaudeTokenOmitted: (reason: string) => { omitted.reason = reason; } } : {}) });
      if (seatToken && !staged.includes(seatToken.step)) {
        if (seatToken.ref.kind === "api-key") return { ok: false as const, code: "api_key_unavailable", message: "This pane cannot apply the selected API key; no Claude process started." };
        const why = omitted.reason ?? "the seat's pane shell can't run the token step";
        tokenWarnings.push(this.claudeManagedLaunch?.tokenNotApplied?.(binding.nodeId, seatToken.ref, why) ?? claudeSeatTokenFallbackNotice(seatToken.ref, why));
      }
      if (opts.beforeNativeDispatch && !opts.beforeNativeDispatch()) return { ok: false as const, code: "selection_changed", message: "Selected history changed before Claude input" };
      // The token step is POSIX shell: a fish pane runs the launch with /bin/sh rather than sourcing it.
      const shellOptions = { sourceInPane: true, ...(seatToken && staged.includes(seatToken.step) ? { posix: true } : {}),
        ...(onInvocation ? { onInvocation } : {}) };
      return assertSelected ? this.tmux.sendShellCommand(session, staged, assertSelected, shellOptions)
        : this.tmux.sendShellCommand(session, staged, undefined, shellOptions);
    };
    const launchNotes = () => (tokenWarnings.length ? { warnings: [...tokenWarnings] } : {});
    const posture = claudePostureFlag(process.env, binding.launchPosture, binding.permissionMode, binding.claudeNativeDefault);
    const autoMode = claudeAutoModeForLaunch(binding.claudeAutoMode);
    if (autoMode.warning) tokenWarnings.push(autoMode.warning);
    const deniedMcpServers = claudeDeniedMcpServersForLaunch(binding.claudeDeniedMcpServers);
    if (deniedMcpServers.warning) tokenWarnings.push(deniedMcpServers.warning);
    let statusLineDecision: import("../domain/types.js").StatusLineDecision | null = null;
    let deniedNotApplied: import("../domain/claude-denied-mcp-servers.js").ClaudeDeniedMcpNotApplied | undefined;
    let capturedDenied: ReturnType<typeof capturedClaudeDeniedMcpServers> = null;
    let claudeNotesFolder: string | null = null;
    const appliedWith = (claudeAutoMode: import("../domain/claude-auto-mode.js").AppliedClaudeAutoMode, args: string[],
      claudeDeniedMcpServers: AppliedClaudeDeniedMcpServers = deniedNotApplied ? null : deniedMcpServers.names ?? null) =>
      ({ ...observeClaudePermission(posture), claudeAutoMode, claudeDenyInsteadOfPrompting: sentClaudeDenyInsteadOfPrompting(args, settingsSeat),
        claudeDeniedMcpServers, ...(deniedNotApplied ? { claudeDeniedMcpNotApplied: deniedNotApplied } : {}),
        ...(claudeNotesFolder ? { claudeNotesFolder } : {}), ...(statusLineDecision ? { statusLineDecision } : {}) });
    // The bridge's version gate reads the Claude this launch runs: the managed launch's selection, and a Node-run script
    // rather than its Node.
    const runs = managed ? managed.selectedScript ?? managed.executable : binding.claudeScript ?? binding.claudeExecutable;
    const hookBridge = (await this.hookBridgeLaunch?.(binding.nodeId, runs ?? undefined)) === true;
    const restorePolicy = this.restoreReadPolicy?.() ?? {};
    const userHome = /^~[\\/]/.test(restorePolicy.extraInstructionFile?.trim() ?? "") ? await restoreSessionUserHome(this.tmux, session) : undefined;
    const settingsSeat = { openrigHome: this.stateDir, session: opts.name };
    const seatFolder = this.prepareSeatFolder ? () => this.prepareSeatFolder!(opts.name, true) : undefined;
    const transportSettings = async (args: string[]) => {
      const denied = deniedMcpServers.names ? { saved: deniedMcpServers.names, previous: capturedDenied,
        onNotApplied: (result: import("../domain/claude-denied-mcp-servers.js").ClaudeDeniedMcpNotApplied) => { deniedNotApplied = result; } } : undefined;
      if (!this.launchTelemetry) args = withClaudeSeatFolder(args, seatFolder, settingsSeat, binding.cwd, tokenWarnings, {
        configDir: managed?.configDir ?? binding.claudeLaunch?.configDir ?? undefined, denied, onSeatFolderAdded: folder => { claudeNotesFolder = folder; },
      });
      return transportClaudeSettings(await this.launchTelemetry?.({
        args, nodeId: binding.nodeId, cwd: binding.cwd, session: opts.name, seatFolder,
        paneSession: binding.tmuxSession!, onSeatFolderAdded: folder => { claudeNotesFolder = folder; }, onStatusLineDecision: decision => { statusLineDecision = decision; },
        configDir: managed?.configDir ?? binding.claudeLaunch?.configDir ?? undefined,
        executable: managed?.executable ?? binding.claudeExecutable, activitySelected: binding.claudeActivitySelected, warnings: tokenWarnings,
        ...(binding.claudeSideload === false ? { claudeSideload: false } : {}),
        ...(denied ? { denied } : {}),
      }) ?? args, settingsSeat, tokenWarnings, binding.claudeLaunch?.args);
    };
    const restoreContext = (nativeSessionId: string) => ({
      openrigHome: this.stateDir, session: opts.name, cwd: binding.cwd, nativeSessionId, ...restorePolicy, userHome,
      ...(binding.claudeSideload === false && this.sideloadOffReads ? { skillReads: this.sideloadOffReads(binding.nodeId) } : {}),
    });
    const remoteControl = this.remoteControlLaunch?.(binding.nodeId) ?? null;
    // A runtime switch's successor also gets its own switch steps (binding.runtimeSwitchAllow), whatever its permission mode.
    // On the team default, the team's roster file too (teamRosterEditRules), the one write its first move makes outside the project.
    const rosterRules = teamRosterEditRules(binding, restorePolicy.workspaceRoot);
    const permissionArgs = (nativeSessionId: string) => withAllowRules(withManagedRestoreReads(operationalLaunchArgs(this.runtime, { ...binding, hookBridge, remoteControl }),
      restoreContext(nativeSessionId)), [...(binding.runtimeSwitchAllow ?? []), ...rosterRules]);
    const permissionArg = (args: string[]) => posture + args.map(arg => ` ${shellQuote(arg)}`).join("");
    // OPR.0.5.3.1: classic-renderer env prefix (default on) → native scrollback for every
    // managed launch path (fresh/resume/fork). "" when overridden off → byte-identical command.
    const rendererPrefix = claudeClassicRendererEnvPrefix(process.env);
    // The survey default (CLAUDE_FEEDBACK_SURVEY_ENV) for the classic commands; a managed command decides it itself.
    const surveyEnv = managed ? {} : await this.claudeManagedLaunch?.feedbackSurveyDefault?.(binding.nodeId, binding.tmuxSession) ?? {};

    // 51-07: a per-agent model declared in the spec (member.model ?? profile ?? defaults, resolved
    // onto binding.model at instantiate) is emitted as `--model <x>` on the launch command. Absent →
    // empty string → the command is byte-identical (regression pin). ADDITIVE ONLY: this sits beside
    // the permissionMode/posture flag but never alters it (the D1 model-only fence). Mirrors codex's
    // modelArg (codex-runtime-adapter.ts). NOTE: the restore path (claude-resume.ts) + the native
    // resume-cmd builder are the named A2 restore-parity follow-on, not this atom.
    const model = binding.model?.trim();
    const modelArg = model ? ` --model ${shellQuote(model)}` : "";
    const effort = binding.effort?.trim();
    const effortArg = effort ? ` --effort ${shellQuote(effort)}` : "";
    const advisor = binding.advisor?.trim();
    const advisorArg = advisor ? ` --advisor ${shellQuote(advisor)}` : "";
    if (!binding.claudeMcp) tokenWarnings.push(...roleMcp.warnings);
    if (binding.claudeMcp && roleMcp.args.length) tokenWarnings.push("Role MCP servers were not loaded because this seat explicitly selects claude_mcp: none.");
    const mcpArgs = [...claudeMcpArgs(binding.claudeMcp), ...(binding.claudeMcp ? [] : roleMcp.args)];
    const mcpArg = mcpArgs.map(arg => ` ${shellQuote(arg)}`).join("");
    // OPR.0.7.0.9: the seat's own additions, after the model, effort and Advisor and before the identity options.
    const additionArgs = seatLaunchAdditionArgs(binding.launchAdditions);
    const additionArg = seatLaunchAdditionShellArgs(binding.launchAdditions, shellQuote); // each flag bare, each value quoted

    // Fork branch: `claude --resume <parent> --fork-session --session-id <fork> --name <seat>`
    // (Claude Code 2.0.73 or later). The fork's own id is chosen here, like a fresh launch's,
    // so the parent token is NEVER persisted onto the new seat record (identity-honesty
    // bedrock) and the fork's argv names the conversation it runs.
    if (opts.forkSource) {
      if (opts.forkSource.kind !== "native_id") {
        return {
          ok: false,
          error: `claude-code fork: ref.kind="${opts.forkSource.kind}" is not supported in v1; use ref.kind="native_id" with the prior conversation's session id`,
        };
      }
      const parentId = opts.forkSource.value?.trim();
      if (!parentId) {
        return { ok: false, error: "claude-code fork: forkSource.value is required (parent native_id)" };
      }
      const forkSessionId = this.sessionIdFactory();
      const forkArgs = permissionArgs(forkSessionId);
      const packetEnv = { ...compactionPacketLaunchEnv(),
        ...claudeMcpLaunchEnv(binding.claudeMcp) };
      const launchArgs = await transportSettings(forkArgs);
      const permissionMode = permissionArg(launchArgs);
      const cmd = managed ? managed.command(["--permission-mode", binding.permissionMode!, ...launchArgs, ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), ...(advisor ? ["--advisor", advisor] : []), ...mcpArgs, ...additionArgs,
        "--resume", parentId, "--fork-session", "--session-id", forkSessionId, "--name", opts.name], packetEnv)
        // The non-managed command text is parsed by the pane shell, so the
        // parent id needs the same quoting as --model/--effort above (and as
        // the codex fork path) — a hostile id must not leave --resume.
        : `${commandEnvPrefix({ ...surveyEnv, ...packetEnv })}${rendererPrefix}${claudeCommand} ${permissionMode}${modelArg}${effortArg}${advisorArg}${mcpArg}${additionArg} --resume ${shellQuote(parentId)} --fork-session --session-id ${forkSessionId} --name ${shellWord(opts.name)}`;
      let shellInvocation = cmd;
      const onInvocation = (invocation: string) => { shellInvocation = invocation; };
      const textResult = managed ? await this.tmux.sendShellCommand(binding.tmuxSession, cmd, beforeManagedInput, { onInvocation })
        : await sendClassic(cmd, onInvocation);
      if (!textResult.ok) {
        return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
      }
      const enterResult = managed || this.seatLaunchEnvironment ? { ok: true as const } : await this.tmux.sendKeys(binding.tmuxSession, ["Enter"]);
      if (!enterResult.ok) {
        return { ok: false, error: `Failed to send Enter: ${enterResult.message}` };
      }
      // Readiness proves the fork's Claude by this launch, as it proves a fresh one: by the fork's own --session-id in the
      // pane's foreground process. Without the record, a Claude that runs as a child of a shell (a launch the pane's shell
      // sources in a subshell, or a claude alias or function) reads as a shell that isn't idle, and readiness waited until
      // it timed out while the fork ran.
      launches.set(binding.nodeId, {
        binding, token: forkSessionId, inPlace: opts.inPlace === true, shellInvocation,
        executable: recordedExecutable, scriptLaunch: recordedIsScript, selectedScript: recordedScript,
      });
      // As with a fresh launch, nothing is read back from Claude's session files: a same-name
      // file can belong to an earlier occupant or another seat sharing the config directory.
      return { ok: true, resumeToken: forkSessionId, resumeType: "claude_id", appliedLaunch: appliedWith(autoMode.block ?? null, launchArgs), ...launchedExecutable, ...lookupResult, ...launchNotes() };
    }

    const generatedSessionId = opts.resumeToken ? null : this.sessionIdFactory();
    let launchArgs = permissionArgs(opts.resumeToken ?? generatedSessionId!);
    // A seat that records Claude rules sends its composed rule lists and permission hook, not the running process's.
    const continuation = opts.resumeToken ? binding.claudeLaunch : undefined;
    const replacedRosterRules = replacedTeamRosterEditRules(restorePolicy.workspaceRoot);
    const seatPolicy = binding.claudePermissions !== undefined ? composedSeatPermissionPolicy(launchArgs) : undefined;
    // The model captured arguments carry, and which evidence decided it: this launch's own kept model, the running
    // --model, else the seat's saved one (binding.model), else none.
    const modelChoice = continuation?.args ? resolveContinuationModel({ captured: continuation.args, keep: continuation.keepModel, saved: model }) : undefined;
    let nativeArgs = resumedClaudeArguments(continuation, ["--permission-mode", binding.permissionMode!, ...launchArgs, ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), ...(advisor ? ["--advisor", advisor] : []), ...mcpArgs, ...additionArgs,
      ...(opts.resumeToken ? ["--resume", opts.resumeToken] : ["--session-id", generatedSessionId!]), "--name", opts.name], opts.resumeToken ?? generatedSessionId!, effort, posture, autoMode.block ?? null, settingsSeat, seatPolicy,
      continuation?.args ? [...managedRestoreReadRules(restoreContext(opts.resumeToken!)), ...rosterRules, ...decisionsReaderRules(binding)] : [],
      replacedRosterRules, modelChoice, deniedMcpServers.names ?? null);
    if (continuation?.args) {
      const warning = legacyClaudeMcpOptOutWarning(continuation.args, binding.claudeMcp, continuation.openrigMcpOptOut);
      if (warning) tokenWarnings.push(warning);
      nativeArgs = reconcileClaudeRoleMcp(nativeArgs, roleMcp.args, binding.claudeMcp, continuation.openrigMcpOptOut);
    }
    const sentNative = !!managed || !!(opts.resumeToken && binding.claudeLaunch?.args && binding.claudeExecutable);
    // The captured arguments were what this launch sent; otherwise it sent its ordinary ones, which carry the seat's own
    // choices, so the continuation's notes don't apply.
    const sentContinuation = sentNative && !!continuation?.args;
    if (seatPolicy && sentContinuation && !sendsSeatPermissionPolicy(nativeArgs, seatPolicy, settingsSeat)) tokenWarnings.push(CONTINUATION_RULES_NOT_APPLIED);
    if (sentContinuation) {
      tokenWarnings.push(...continuationChoiceNotes(continuation, posture, modelChoice, { rules: replacedRosterRules, sentArgs: nativeArgs, seat: settingsSeat }));
    }
    const packetEnv = { ...compactionPacketLaunchEnv(),
      ...claudeMcpLaunchEnv(binding.claudeMcp, continuation?.openrigMcpOptOut) };
    // Only captured arguments hold a list that can stand in for a saved one that doesn't fit.
    if (sentNative && continuation?.args) capturedDenied = capturedClaudeDeniedMcpServers(continuation, settingsSeat);
    if (sentNative) nativeArgs = await transportSettings(nativeArgs);
    else launchArgs = await transportSettings(launchArgs);
    const permissionMode = permissionArg(launchArgs);
    const cmd = managed ? managed.command(nativeArgs, { ...(opts.resumeToken ? claudeResumeLaunchEnv(opts.resumeToken) : {}), ...packetEnv }) : opts.resumeToken
      ? `${claudeResumeLaunchPrefix(opts.resumeToken)}${commandEnvPrefix({ ...surveyEnv, ...packetEnv })}${rendererPrefix}${claudeCommand} ${permissionMode}${modelArg}${effortArg}${advisorArg}${mcpArg}${additionArg} --resume ${shellQuote(opts.resumeToken)} --name ${shellWord(opts.name)}`
      : `${commandEnvPrefix({ ...surveyEnv, ...packetEnv })}${rendererPrefix}${claudeCommand} ${permissionMode}${modelArg}${effortArg}${advisorArg}${mcpArg}${additionArg} --session-id ${generatedSessionId} --name ${shellWord(opts.name)}`;

    const configPrefix = binding.claudeLaunch?.configDir != null && this.seatLaunchEnvironment ? `CLAUDE_CONFIG_DIR=${shellQuote(binding.claudeLaunch.configDir)} ` : "";
    const classicCommand = configPrefix + (opts.resumeToken && binding.claudeLaunch?.args && binding.claudeExecutable
      ? `${claudeResumeLaunchPrefix(opts.resumeToken)}${commandEnvPrefix({ ...surveyEnv, ...packetEnv })}exec ${wrapperPrefix}${shellQuote(binding.claudeExecutable)}${binding.claudeScript ? ` ${shellQuote(binding.claudeScript)}` : ""} ${nativeArgs.map(shellQuote).join(" ")}` : cmd);
    if (!managed && binding.claudeLaunch?.configDir !== undefined && !configPrefix) tokenWarnings.push("This classic launch cannot privately apply the captured config selector; ordinary pane selection is used.");
    // Recorded from the arguments actually sent: captured continuation arguments carry the running process's settings.
    const sentAutoMode = sentNative ? sentClaudeAutoMode(nativeArgs, settingsSeat) : autoMode.block ?? null;
    if (sentAutoMode === undefined) tokenWarnings.push("The running Claude's --settings is a file, so this relaunch can't set or check its auto mode block; status shows the block as unknown.");
    // Captured arguments sent again can hold a key OpenRig didn't send, which is recorded as such.
    // A handwritten list that was sent stays on record when its settings are too large to read back.
    const sentDenied = deniedNotApplied && capturedDenied?.handwritten ? handwrittenClaudeDeniedMcpServers(capturedDenied.value)
      : continuation?.args && sentNative ? appliedClaudeDeniedMcpServers(nativeArgs, settingsSeat, deniedNotApplied ? continuation.appliedDeniedMcpServers : deniedMcpServers.names)
      : sentNative ? sentClaudeDeniedMcpServers(nativeArgs, settingsSeat) : deniedNotApplied ? null : deniedMcpServers.names ?? null;
    if (sentDenied && "handwritten" in sentDenied && !deniedNotApplied) tokenWarnings.push(keptClaudeDeniedMcpServersWarning(opts.name, !!deniedMcpServers.warning));
    if (sentDenied === undefined) tokenWarnings.push("The running Claude's --settings is a file, so this relaunch can't set or check its denied MCP server list; status shows the list as unknown.");
    const launchApplied = appliedWith(sentAutoMode === undefined ? { unknown: "settings_file" } : sentAutoMode, sentNative ? nativeArgs : launchArgs,
      sentDenied === undefined ? { unknown: "settings_file" } : sentDenied);

    if (opts.beforeNativeDispatch && !opts.beforeNativeDispatch()) return { ok: false, error: "Selected history changed during Claude launch preparation; no native command was sent.", recovery: "attention_required" };
    const inPlace = opts.inPlace === true && !opts.resumeToken;
    let shellInvocation = managed ? cmd : classicCommand;
    const onInvocation = inPlace ? (invocation: string) => { shellInvocation = invocation; } : undefined;
    const textResult = managed
      ? (onInvocation
        ? await this.tmux.sendShellCommand(binding.tmuxSession, cmd, beforeManagedInput, { onInvocation })
        : await this.tmux.sendShellCommand(binding.tmuxSession, cmd, beforeManagedInput))
      : await sendClassic(classicCommand, onInvocation);
    if (!textResult.ok) {
      return { ok: false, error: `Failed to send launch command: ${textResult.message}` };
    }
    // Send Enter to execute
    const enterResult = managed || this.seatLaunchEnvironment ? { ok: true as const }
      : await (assertSelected ? this.tmux.sendKeys(binding.tmuxSession, ["Enter"], assertSelected) : this.tmux.sendKeys(binding.tmuxSession, ["Enter"]));
    if (!enterResult.ok) {
      return { ok: false, error: `Failed to send Enter: ${enterResult.message}` };
    }

    const launch: ClaudeLaunch = { binding, token: opts.resumeToken ?? generatedSessionId!,
      inPlace, ...(inPlace ? { shellInvocation } : {}), executable: recordedExecutable,
      scriptLaunch: recordedIsScript, selectedScript: recordedScript };
    launches.set(binding.nodeId, launch);
    if (opts.resumeToken) {
      // A launch sent through sendShellCommand (managed, or classic with the seat's launch environment) went as a staged
      // script, run by the line it typed; that line marks this launch in the pane. One typed inline has none.
      const launchLine = managed || this.seatLaunchEnvironment ? this.tmux.stagedLaunchTypedLine?.(binding.tmuxSession) : undefined;
      const verification = await this.verifyResumeLaunch(binding, launchLine, opts.observeClaudeReopen
        ? { fork: { nativeId: opts.resumeToken, typedLine: managed || this.seatLaunchEnvironment ? launchLine : classicCommand } } : undefined);
      // The process readiness pinned first, if it observed one: the caller records it, not a later read.
      const launchedProcess = launch.process ? { launchedProcess: { ...launch.process } } : {};
      // A launch kept for attention still runs: its notes (such as rules not applied) go with that result too.
      if (!verification.ok) return { ...verification, ...launchedProcess,
        ...(verification.recovery === "attention_required" ? { ...launchNotes(), appliedLaunch: launchApplied } : {}) };
      if (verification.warnings) tokenWarnings.push(...verification.warnings);
      return { ok: true, resumeToken: opts.resumeToken, resumeType: "claude_id", appliedLaunch: launchApplied,
        ...(verification.claudeReopenReady ? { claudeReopenReady: true } : {}),
        ...launchedProcess, ...launchedExecutable, ...lookupResult, ...launchNotes() };
    }

    // Fresh launches already have an explicit --session-id. A same-name file
    // can belong to another seat sharing the Claude config directory.
    return { ok: true, resumeToken: generatedSessionId!, resumeType: "claude_id", appliedLaunch: launchApplied, ...launchedExecutable, ...lookupResult, ...launchNotes() };
  }

  /** #3766: whether a launch of this seat by `executable` adds the hook bridge now (the seat's opt-in and that Claude's
   *  version, read by the bridge's bounded reader). Read-only, for the in-place restart's plan. OpenRig's status line and
   *  activity hooks are the launch telemetry step's, which the restart's command runs as a launch does. */
  async restartSelections(nodeId: string, executable: string, opts: { preview?: boolean } = {}): Promise<OwnedSettingSelection> {
    const hookBridge = (await this.hookBridgeLaunch?.(nodeId, executable, opts.preview ? { preview: true } : undefined)) === true;
    return {
      hookBridge: hookBridge ? { on: true } : { on: false, why: "this seat's hook bridge isn't selected for this Claude (the seat hasn't opted in, or the Claude's version is unsupported or couldn't be read); delivery stays typed" },
    };
  }

  /** Read once per restart observation, before change detection and plan validation. */
  restartRoleMcp(binding: NodeBinding): RoleMcpLaunch {
    const roleMcp = this.roleMcp?.(binding.nodeId, "claude-code", binding.roleMcpEntries) ?? { args: [], warnings: [] };
    return { args: roleMcp.args, warnings: !binding.claudeMcp ? roleMcp.warnings
      : roleMcp.args.length ? ["Role MCP servers were not loaded because this seat explicitly selects claude_mcp: none."] : [] };
  }

  /** #3766: the in-place restart's command, built and not sent. It runs `executable` with `args` exactly (composed from
   *  the running launch, claude-restart-compose.ts) and `--resume`, through the seat's own launch shape: the managed
   *  launch's environment for a seat with a permission mode, else the seat launch environment and its token step, as any
   *  launch of this seat. The arguments already carry the restart's model choice (resolveContinuationModel, applied where
   *  the restart composes them), so no saved choice is laid over them here. MCP arguments and provenance come from the
   *  validated observation, with no declaration re-read. */
  async buildRestartCommand(binding: NodeBinding, opts: { resumeToken: string; executable: string; args: readonly string[];
    mcpEnv?: Readonly<Record<string, string>>;
    /** The running Claude's own arguments: the settings files they name aren't pruned while it may still run. */
    liveArgs?: readonly string[]; configDir: string | null | undefined; launchShell?: string;
    /** The current occupant's recorded deny list, for what a fallback records. */
    appliedDeniedMcpServers?: AppliedClaudeDeniedMcpServers }): Promise<{ ok: true; command: string; core: string; posix: boolean; warnings: string[]; claudeNotesFolder?: string | null; statusLineDecision?: import("../domain/types.js").StatusLineDecision | null; claudeDenyInsteadOfPrompting?: import("../domain/claude-permission-rules.js").AppliedClaudeDenyInsteadOfPrompting; appliedLaunch?: import("../domain/permission-drift.js").AppliedLaunchObservation } | { ok: false; error: string }> {
    if (!binding.tmuxSession) return { ok: false, error: "No tmux session bound; nothing was built." };
    const session = binding.tmuxSession;
    const warnings: string[] = [];
    let statusLineDecision: import("../domain/types.js").StatusLineDecision | null | undefined = this.launchTelemetry && binding.cwd ? null : undefined;
    let claudeNotesFolder: string | null = null;
    const decisionResult = () => ({ claudeNotesFolder, ...(statusLineDecision === undefined ? {} : { statusLineDecision }) });
    const settingsSeat = { openrigHome: this.stateDir, session: session };
    let fellBack = false;
    let appliedLaunch: import("../domain/permission-drift.js").AppliedLaunchObservation | undefined;
    let claudeDenyInsteadOfPrompting: import("../domain/claude-permission-rules.js").AppliedClaudeDenyInsteadOfPrompting | undefined;
    const launchResult = () => ({ ...decisionResult(), ...(claudeDenyInsteadOfPrompting === undefined ? {} : { claudeDenyInsteadOfPrompting }), ...(appliedLaunch ? { appliedLaunch } : {}) });
    let managed: Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>> | undefined;
    if (binding.permissionMode !== undefined) {
      try {
        if (!this.claudeManagedLaunch) throw new NativePermissionSupportUnavailable("The managed Claude launch is unavailable in this daemon; nothing was built.", "managed launch wiring is unavailable");
        managed = await this.claudeManagedLaunch!.prepare({ nodeId: binding.nodeId, cwd: binding.cwd, executable: opts.executable,
          ...(opts.configDir !== undefined ? { continuationConfigDir: opts.configDir } : {}),
          ...(binding.launchWrapper?.length ? { launchWrapper: binding.launchWrapper } : {}),
          session: session, pane: binding.tmuxPane, generation: binding.launchGeneration,
          ...(binding.claudeSideload !== undefined ? { claudeSideload: binding.claudeSideload } : {}) }, binding.permissionMode);
      } catch (error) {
        const warning = automaticPermissionFallbackWarning(error, binding.permissionMode, binding.automaticPermissionFallback);
        if (!warning) return { ok: false, error: (error as Error).message };
        binding = { ...binding, ...binding.automaticPermissionFallback, permissionMode: undefined };
        warnings.push(warning);
        fellBack = true;
        const restorePolicy = this.restoreReadPolicy?.() ?? {};
        const userHome = /^~[\\/]/.test(restorePolicy.extraInstructionFile?.trim() ?? "") ? await restoreSessionUserHome(this.tmux, session) : undefined;
        const restoreContext = { openrigHome: this.stateDir, session, cwd: binding.cwd, nativeSessionId: opts.resumeToken, ...restorePolicy, userHome,
          ...(binding.claudeSideload === false && this.sideloadOffReads ? { skillReads: this.sideloadOffReads(binding.nodeId) } : {}) };
        const policy = composedSeatPermissionPolicy(withManagedRestoreReads(operationalLaunchArgs(this.runtime, binding), restoreContext));
        // No model input: the composed arguments already carry the restart's model choice.
        const args = resumedClaudeArguments({ args: [...opts.args], warnings: [] }, [], opts.resumeToken, undefined,
          claudePostureFlag(process.env, binding.launchPosture), undefined, settingsSeat, policy,
          [...managedRestoreReadRules(restoreContext), ...teamRosterEditRules(binding, restorePolicy.workspaceRoot), ...decisionsReaderRules(binding)]);
        opts = { ...opts, args: args.slice(0, -2) };
      }
    }
    // #3245: with launch.claude_sideload off the relaunch reads its skills by path; the kept arguments may predate that.
    const skillRules = binding.claudeSideload === false && this.sideloadOffReads ? sideloadOffSkillReadRules(this.sideloadOffReads(binding.nodeId)) : [];
    let composed: string[] = [...withAllowedRules(opts.args, skillRules), "--resume", opts.resumeToken];
    const packetEnv = { ...compactionPacketLaunchEnv(),
      ...opts.mcpEnv };
    // The survey default (CLAUDE_FEEDBACK_SURVEY_ENV) for the classic command below; a managed command decides it itself.
    const surveyEnv = managed ? {} : await this.claudeManagedLaunch?.feedbackSurveyDefault?.(binding.nodeId, session) ?? {};
    // The step every launch runs on its settings: OpenRig's status line (the collector, throttled as the seat selects now)
    // and activity hooks are composed into this launch's own settings, and an earlier launch's are replaced. The project's
    // shared settings aren't cleaned here: the running Claude may still read them, and the stop can still be refused.
    const seatFolder = this.prepareSeatFolder ? () => this.prepareSeatFolder!(session, true) : undefined;
    if (this.launchTelemetry && binding.cwd) {
      composed = await this.launchTelemetry({ args: composed, nodeId: binding.nodeId, cwd: binding.cwd, session: session,
        paneSession: session, seatFolder, ...(opts.configDir ? { configDir: opts.configDir } : {}), executable: opts.executable,
        warnings, keepProjectSettings: true, onSeatFolderAdded: folder => { claudeNotesFolder = folder; }, onStatusLineDecision: decision => { statusLineDecision = decision; },
        ...(binding.claudeSideload === false ? { claudeSideload: false } : {}) });
    } else composed = withClaudeSeatFolder(composed, seatFolder, settingsSeat, binding.cwd, warnings, {
      configDir: opts.configDir ?? undefined, onSeatFolderAdded: folder => { claudeNotesFolder = folder; },
    });
    const nativeArgs = transportClaudeSettings(composed, settingsSeat, warnings, [...opts.args, ...(opts.liveArgs ?? [])]);
    claudeDenyInsteadOfPrompting = sentClaudeDenyInsteadOfPrompting(nativeArgs, settingsSeat);
    if (fellBack) {
      const autoMode = sentClaudeAutoMode(nativeArgs, settingsSeat);
      const denied = appliedClaudeDeniedMcpServers(nativeArgs, settingsSeat, opts.appliedDeniedMcpServers);
      appliedLaunch = { ...observeClaudePermission(claudePostureFlag(process.env, binding.launchPosture)),
        claudeAutoMode: autoMode === undefined ? { unknown: "settings_file" } : autoMode,
        claudeDeniedMcpServers: denied === undefined ? { unknown: "settings_file" } : denied, claudeDenyInsteadOfPrompting };
    }
    if (managed) {
      warnings.push(...managed.warnings);
      try {
        const command = managed.command(nativeArgs, { ...claudeResumeLaunchEnv(opts.resumeToken), ...packetEnv });
        return { ok: true, command, core: command, posix: false, warnings, ...launchResult() };
      } catch (error) { return { ok: false, error: (error as Error).message }; }
    }
    let wrapperPrefix = "";
    if (binding.launchWrapper?.length) {
      if (!this.seatLaunchEnvironment) return { ok: false, error: "launch_wrapper support unavailable; nothing was built." };
      try { wrapperPrefix = this.seatLaunchEnvironment.resolveLaunchWrapper(binding.launchWrapper).map(shellQuote).join(" ") + " "; }
      catch { return { ok: false, error: "launch_wrapper unavailable; nothing was built." }; }
    }
    const configPrefix = opts.configDir != null && this.seatLaunchEnvironment ? `CLAUDE_CONFIG_DIR=${shellQuote(opts.configDir)} ` : "";
    if (opts.configDir != null && !configPrefix) warnings.push("This launch cannot privately apply the running Claude's config selector; ordinary pane selection is used.");
    // Guard the complete envelope: assignments must reach exec, not cd, and a missing cwd must stop its setup steps too.
    // The guard exits only the staged subshell, including when the pane itself is fish.
    const guardedCwd = fellBack && !!binding.cwd && process.platform !== "win32";
    const inWorkingDirectory = (command: string) => guardedCwd ? `cd ${shellQuote(binding.cwd)} || exit\n${command}` : command;
    // #3245: with launch.claude_sideload off the classic relaunch drops the plugin variable the pane's shell may have (a
    // managed launch forwards only the names it chooses). `env -u` works in any pane shell, and its exec keeps the process
    // the shell exec'd, so Claude stays the pane's process.
    const unsetPrefix = binding.claudeSideload === false ? `/usr/bin/env -u ${CLAUDE_PLUGIN_DIRS_ENV} ` : "";
    const core = `${configPrefix}${claudeResumeLaunchPrefix(opts.resumeToken)}${commandEnvPrefix({ ...surveyEnv, ...packetEnv })}exec ${unsetPrefix}${wrapperPrefix}${shellQuote(opts.executable)} ${nativeArgs.map(shellQuote).join(" ")}`;
    if (!this.seatLaunchEnvironment) return { ok: true, command: inWorkingDirectory(core), core: inWorkingDirectory(core), posix: guardedCwd, warnings, ...launchResult() };
    let seatToken: ReturnType<ClaudeManagedLaunch["seatTokenLaunch"]> = null;
    try { seatToken = this.claudeManagedLaunch?.seatTokenLaunch?.(binding.nodeId) ?? null; }
    catch (error) { return { ok: false, error: (error as Error).message }; }
    if (seatToken) warnings.push(...seatToken.warnings);
    try {
      const omitted: { reason?: string } = {};
      const command = await this.seatLaunchEnvironment.command(session, core, { nodeId: binding.nodeId, generation: binding.launchGeneration,
        runtime: this.runtime, ...(binding.launchWrapper?.length ? { launchWrapper: binding.launchWrapper } : {}), claudeShellLookup: false,
        ...(seatToken ? { claudeTokenStep: seatToken.step, onClaudeTokenOmitted: (reason: string) => { omitted.reason = reason; } } : {}),
        ...(opts.launchShell !== undefined ? { launchShell: opts.launchShell } : {}) });
      if (seatToken && !command.includes(seatToken.step)) {
        if (seatToken.ref.kind === "api-key") return { ok: false, error: "This pane cannot apply the seat's selected API key; nothing was built." };
        const why = omitted.reason ?? "the seat's pane shell can't run the token step";
        warnings.push(this.claudeManagedLaunch?.tokenNotApplied?.(binding.nodeId, seatToken.ref, why) ?? claudeSeatTokenFallbackNotice(seatToken.ref, why));
      }
      return { ok: true, command: inWorkingDirectory(command), core: inWorkingDirectory(core), posix: guardedCwd || (!!seatToken && command.includes(seatToken.step)), warnings, ...launchResult() };
    } catch (error) { return { ok: false, error: `The seat's launch environment couldn't be built: ${(error as Error).message}` }; }
  }

  /** #3766: type a command buildRestartCommand built into the pane's shell, then prove the resume as a launch does.
   *  Nothing is prepared again, and no native prompt is answered for the seat (the trust prompt's auto-drive included). */
  async sendRestartCommand(binding: NodeBinding, built: { command: string; posix: boolean }, launch: { resumeToken: string; executable: string }): Promise<HarnessLaunchResult> {
    const session = binding.tmuxSession!;
    const sent = await this.tmux.sendShellCommand(session, built.command, undefined, { sourceInPane: true, ...(built.posix ? { posix: true } : {}) });
    if (!sent.ok) return { ok: false, error: `Failed to send the restart command: ${sent.message}` };
    return this.verifyRestartInPane(binding, launch, this.tmux.stagedLaunchTypedLine?.(session));
  }

  /** #3766: prove a restart's resume that the caller started (a respawned pane, or sendRestartCommand). */
  async verifyRestartInPane(binding: NodeBinding, launch: { resumeToken: string; executable: string }, launchLine?: string): Promise<HarnessLaunchResult> {
    const pinned = { binding, token: launch.resumeToken, inPlace: false, executable: launch.executable,
      scriptLaunch: fileStartsWithShebang(launch.executable) } as { binding: NodeBinding; token: string; inPlace?: boolean; executable?: string; scriptLaunch?: boolean; process?: ClaudeLaunchedProcess };
    this.autoLaunches.set(binding.nodeId, pinned);
    const verification = await this.verifyResumeLaunch(binding, launchLine, { autoDrive: false });
    const launchedProcess = pinned.process ? { launchedProcess: { ...pinned.process } } : {};
    return { ...verification, ...launchedProcess };
  }

  async checkReady(binding: NodeBinding, options?: ReadinessOptions): Promise<ReadinessResult> {
    binding = { ...binding };
    if (!binding.tmuxSession) {
      return { ready: false, reason: "No tmux session bound" };
    }
    const alive = await this.tmux.hasSession(binding.tmuxSession);
    if (!alive) {
      return { ready: false, reason: "tmux session not responsive" };
    }

    const launch = this.launchRecords(binding).get(binding.nodeId);
    const committedFork = launch?.committedFork && launchMatchesBinding(launch, binding) ? launch : undefined;
    // A fork can share the canonical session with other panes. Read the bound pane even when it is not selected.
    const forkPane = committedFork ? binding.tmuxPane : undefined;
    const paneTarget = forkPane || binding.tmuxSession;
    const paneCommand = forkPane ? await this.tmux.getPaneCommand(forkPane) : await readNamedSessionCommand(this.tmux, binding.tmuxSession);
    const paneContent = (await this.tmux.capturePaneContent(paneTarget, 40)) ?? "";
    const listProcesses = options?.observationPass
      ? options.observationPass.lister(this.listProcesses ?? listNativeProcessesOrThrow, this.listProcesses ?? listNativeProcesses)
      : this.listProcesses;
    let historyProbe = await this.assessManagedProbe(binding, paneCommand, paneContent, options, listProcesses);
    // A "No conversation found" above the line that ran the pane's current launch is an earlier launch's (the rule both
    // resume verifiers use), so readiness judges what this launch drew below that line. The tmux adapter keeps that line
    // for whichever adapter staged the launch; with none (an inline launch, or a daemon restart since), the report stands.
    const typedLine = historyProbe.code === "no_conversation_found"
      ? (committedFork ? committedFork.shellInvocation : this.tmux.stagedLaunchTypedLine?.(binding.tmuxSession))
      : undefined;
    if (typedLine) {
      const report = noConversationFoundOwner(paneContent, { typedLine,
        unread: !committedFork && this.tmux.stagedLaunchUnread?.(binding.tmuxSession) === true });
      if (report.owner === "earlier" && report.since !== undefined) {
        historyProbe = await this.assessManagedProbe(binding, paneCommand, report.since, options, listProcesses);
      }
    }
    const probe = await this.assessInPlaceProbe(binding, historyProbe);

    // A script-launched Claude reads as `sh` until the script hands over the foreground, so the label alone
    // is not a return to a shell. Say so only for a proven idle shell (the rule Codex's checkReady uses).
    if (probe.code === "returned_to_shell"
      && !await verifyPaneIdleShell({ target: paneTarget, tmux: this.tmux, listProcesses })) {
      return {
        ready: false,
        reason: "The pane shows a shell that is not a proven idle shell; a launch script may still be starting Claude.",
        code: "awaiting_runtime",
      };
    }
    // A proven idle shell showing not-found for the launched Claude says why. It stays a wait: the line may be an earlier
    // launch's, still on screen while this launch's command is dispatched but not yet run.
    const notFound = probe.code === "returned_to_shell"
      ? claudeNotFoundLine(paneContent, this.launchRecords(binding).get(binding.nodeId)?.executable ?? binding.claudeExecutable) : null;
    if (notFound) return { ready: false, reason: claudeNotFoundReason(notFound), code: "returned_to_shell" };
    // So does the wrapped launch's refusal of a claude function or alias (#3746).
    const lookup = probe.code === "returned_to_shell" && mayShowWrappedLookupRefusal(paneContent)
      ? claudeWrappedLookupLine((await this.tmux.capturePaneContent(paneTarget, 40, { joinWrappedLines: true })) ?? paneContent)
      : null;
    if (lookup) return { ready: false, reason: claudeWrappedLookupReason(lookup), code: "returned_to_shell" };
    // Claude's sideload refusal says why too, read from a joined capture so a wrapped refusal line stays whole. It stays
    // a wait for the same reason.
    const refusal = probe.code === "returned_to_shell" && mayShowSideloadRefusal(paneContent)
      ? claudeSideloadRefusalLine((await this.tmux.capturePaneContent(paneTarget, 40, { joinWrappedLines: true })) ?? paneContent)
      : null;
    if (refusal) return { ready: false, reason: claudeSideloadRefusalReason(refusal, this.sideloadPolicyFile(), binding.claudeSideload), code: "returned_to_shell" };

    if (probe.status === "resumed") return "provedWithoutLaunch" in probe ? { ready: true, provedWithoutLaunch: true } : { ready: true };
    return { ready: false, reason: probe.detail, code: probe.code };
  }

  /** #3245: the managed settings file that sets disableSideloadFlags, read only to explain a refusal. */
  private sideloadPolicyFile(): string | undefined {
    return claudeSideloadPolicyFile((file) => this.fs.readFile(file));
  }

  /** Best-effort public seam for tmux-bound Claude sessions adopted outside the launch path. */
  ensureContextCollector(binding: { nodeId?: string; cwd?: string | null; tmuxSession?: string | null }): void {
    this.provisionContextCollector(binding);
  }

  /** Identify the layer that will lose its owned entries; apply only after the replacement launch settings are ready. */
  prepareLegacyLaunchSettingsCleanup(cwd: string, nodeId: string, warnings: string[], paneSession?: string): ClaudeLocalSettingsCleanup | undefined {
    const file = nodePath.join(cwd, ".claude", "settings.local.json");
    if (!this.fs.exists(file)) return;
    const warn = () => warnings.push("OpenRig left the prior Claude project settings in place because their ownership or contents could not be verified.");
    const shared = () => this.isSharedLegacyCollector(cwd, file, nodeId, { paneSession });
    try {
      if (!fs.lstatSync(nodePath.dirname(file)).isDirectory()) return;
      const previous = readSettingsFile(file);
      const parsed: unknown = JSON.parse(previous);
      if (!isPlainObject(parsed) || shared()) return;
      const oldCommand = isPlainObject(parsed.statusLine) ? parsed.statusLine.command : undefined;
      if (!removeOwnedClaudeSettings(parsed)) return;
      if (fs.lstatSync(file).nlink !== 1) throw new Error("Project settings are not a private file");
      return { file, apply: () => {
        try {
          if (shared()) return;
          replaceClaudeFragment(file, JSON.stringify(parsed, null, 2), previous, cwd);
          removeRepointedLegacyCollector(cwd, oldCommand, path => this.isSharedLegacyCollector(cwd, path, nodeId));
        } catch { warn(); }
      } };
    } catch { warn(); }
  }

  /** Best-effort public seam for user-scope Claude bootstrap used by managed sessions. */
  ensureManagedBootstrap(binding: { nodeId?: string; cwd?: string | null; tmuxSession?: string | null; permissionMode?: NodeBinding["permissionMode"]; accountHome?: string | null }): void {
    this.provisionManagedBootstrap(binding);
  }

  // -- Private helpers --

  private launchRecords(binding: NodeBinding): Map<string, ClaudeLaunch> {
    return binding.stagedClaudeFork ? this.stagedForkLaunches : this.autoLaunches;
  }

  finishStagedClaudeFork(staged: NodeBinding, committed?: NodeBinding): void {
    const launch = this.stagedForkLaunches.get(staged.nodeId);
    if (!launch || launch.binding.tmuxSession !== staged.tmuxSession || launch.binding.tmuxPane !== staged.tmuxPane
      || launch.binding.launchGeneration !== staged.launchGeneration) return;
    this.stagedForkLaunches.delete(staged.nodeId);
    if (committed && committed.nodeId === staged.nodeId && committed.tmuxPane === staged.tmuxPane
      && committed.launchGeneration === staged.launchGeneration) {
      this.autoLaunches.set(committed.nodeId, { ...launch, binding: committed, committedFork: true });
    }
  }

  /** An in-place launch keeps the retiree's scrollback. Its readiness requires a current
   * prompt and stable process proof for that exact launch. Missing observations stay inconclusive. */
  private async assessInPlaceProbe(
    binding: NodeBinding,
    historyProbe: ReturnType<typeof assessNativeResumeProbe>,
  ) {
    const launches = this.launchRecords(binding);
    const launch = launches.get(binding.nodeId);
    if (historyProbe.status !== "resumed" || !launch?.inPlace || !binding.tmuxPane || !binding.tmuxSession
      || !launchMatchesBinding(launch, binding)) return historyProbe;

    const { shellInvocation } = launch;
    let screen: string | null = null;
    try {
      screen = shellInvocation ? await this.tmux.capturePaneScreen(binding.tmuxPane, { joinWrappedLines: true })
        : await this.tmux.capturePaneScreen(binding.tmuxPane);
    } catch { /* unavailable */ }
    // Missing process evidence is unknown, not a conflicting recipient. Keep that distinction
    // while requiring positive launch evidence before admitting the current prompt below.
    let occupant: "own" | "another" | "unknown" | "absent" = "unknown";
    try { occupant = await this.paneOccupant(binding, false, { positiveConflictOnly: true }); } catch { /* unavailable */ }
    if (launches.get(binding.nodeId) !== launch) return {
      status: "inconclusive" as const, code: "awaiting_runtime", detail: "The in-place launch changed during readiness observation.",
    };
    if (occupant === "another") return {
      status: "inconclusive" as const, code: "claude_launch_identity_conflict",
      detail: "A different runtime identity occupies the in-place launch's pane.",
    };
    if (!screen?.trim()) return {
      status: "inconclusive" as const, code: "awaiting_runtime",
      detail: "The in-place launch's current Claude prompt could not be observed.",
    };
    // A retained frame can precede the shell's echo while the new Claude already owns the foreground.
    // Use the command sent to this pane so the boundary works with any shell prompt.
    if (shellInvocation) {
      const rows = screen.split(/\r?\n/);
      const launchRow = rows.map(row => row.includes(shellInvocation)).lastIndexOf(true);
      if (launchRow >= 0) screen = rows.slice(launchRow + 1).join("\n");
    }
    // Require the current frame and the same exact, stable process proof as managed headerless readiness.
    const current = await this.assessManagedProbe(binding, null, screen, { requireCurrentLaunch: true });
    if (launches.get(binding.nodeId) !== launch) return {
      status: "inconclusive" as const, code: "awaiting_runtime", detail: "The in-place launch changed during readiness observation.",
    };
    return current;
  }

  private async assessManagedProbe(binding: NodeBinding, paneCommand: string | null, paneContent: string, options?: ReadinessOptions & { requireCurrentLaunch?: boolean; consoleProcesses?: typeof readWindowsConsoleProcesses }, listProcesses = this.listProcesses) {
    const input = { runtime: "claude-code", paneCommand, paneContent };
    let probe = assessNativeResumeProbe(input);
    // Headerless managed launches (including bypass mode) use the same readiness
    // precedence as resume. This candidate result is returned only after the
    // exact launch identity below is proved; screen text alone is insufficient.
    const verifiedProbe = assessNativeResumeProbe({ ...input,
      claudeAutoIdentityVerified: true, claudeResumeIdentityVerified: true });
    if ((!options?.requireCurrentLaunch && probe.status === "resumed") || verifiedProbe.status !== "resumed") return probe;
    if (options?.requireCurrentLaunch) {
      // The shell may use the same ❯ glyph while its new Claude process is still
      // starting. Preserve gate results above, and require Claude's drawn input
      // before pinning that process as the ready launch.
      if (!hasClaudeDrawnInput(paneContent)) return {
        status: "inconclusive" as const, code: "awaiting_runtime",
        detail: "Waiting for Claude to draw its current input frame.",
      };
      probe = {
        status: "inconclusive", code: "awaiting_runtime",
        detail: "Waiting to confirm the new Claude process in this pane.",
      };
    }
    const launches = this.launchRecords(binding);
    const launch = launches.get(binding.nodeId);
    // No launch record (this daemon did not launch the seat): the caller's real binding and the seat's recorded
    // conversation are the proof's inputs. A record for another launch keeps today's result below.
    if (!launch) {
      if (options?.requireCurrentLaunch) return probe;
      return await this.proveWithoutLaunch(binding, options, listProcesses) ? { ...verifiedProbe, provedWithoutLaunch: true } : probe;
    }
    const { tmuxPane, tmuxSession } = binding;
    if (!tmuxPane || !tmuxSession || !launchMatchesBinding(launch, binding)) return probe;
    try {
      const multiplePanesAllowed = launch.committedFork === true;
      const hasExpectedPane = async () => {
        const panes = await listNamedSessionPanes(this.tmux, tmuxSession, multiplePanesAllowed);
        return (multiplePanesAllowed || panes.length === 1) && panes.some(pane => pane.id === tmuxPane);
      };
      if (!await hasExpectedPane()) return probe;
      const observation = { target: tmuxPane, tmux: this.tmux,
        listProcesses: this.listProcesses, expectedToken: launch.token, selectedExecutable: launch.executable,
        scriptLaunch: launch.scriptLaunch, selectedScript: launch.selectedScript, consoleProcesses: options?.consoleProcesses };
      const first = await observeClaudePaneProcess(observation);
      if (!first) return probe;
      // Pin the first exact process for this launch; retries cannot adopt a replacement. It is also
      // the launch's record of the process it started (#1077). A process found through a script launch
      // is trusted on its first sight only once every other check has passed (below), so that an
      // unconfirmed sample is not what the launch is held to.
      const pin = (evidence: NativeProcessEvidence) => {
        launch.evidence = evidence;
        if (first.process.startedAt) launch.process = { pid: first.process.pid, startedAt: first.process.startedAt };
      };
      const firstEvidence = nativeProcessEvidence(first);
      if (!launch.evidence && !first.afterScript) pin(firstEvidence);
      const pinned = launch.evidence ? mergeNativeProcessEvidence(launch.evidence, firstEvidence) : firstEvidence;
      if (!pinned) return probe;
      const native = await observeClaudePaneProcess(observation);
      const confirmed = native && mergeNativeProcessEvidence(pinned, nativeProcessEvidence(native));
      if (!native || !confirmed || !await hasExpectedPane()
        || await (multiplePanesAllowed ? this.tmux.getPanePid(tmuxPane) : readNamedSessionPid(this.tmux, tmuxSession)) !== native.panePid
        || launches.get(binding.nodeId) !== launch) return probe;
      // Another check can pin while this one awaits. Recheck it and keep newly readable boundaries.
      const retained = launch.evidence ? mergeNativeProcessEvidence(launch.evidence, confirmed) : confirmed;
      if (!retained) return probe;
      pin(retained);
      return verifiedProbe;
    } catch { return probe; }
  }

  /** The observation `rig seat clear-attention` uses: the pane's one foreground Claude names exactly `resumeToken`, the
   *  same process in two samples, with no frozen executable, in the session's only pane with an unchanged PID. Reads
   *  only. Anything missing or inconclusive is not proof. */
  private async proveWithoutLaunch(binding: NodeBinding, options: ReadinessOptions | undefined, listProcesses = this.listProcesses): Promise<boolean> {
    const token = options?.resumeToken?.trim();
    if (!token || !binding.tmuxPane || !binding.tmuxSession) return false;
    try {
      const panes = await listNamedSessionPanes(this.tmux, binding.tmuxSession);
      if (panes.length !== 1 || panes[0]?.id !== binding.tmuxPane) return false;
      const native = await verifyClaudePaneProcess({ target: binding.tmuxPane, tmux: this.tmux,
        listProcesses, expectedToken: token, rotation: options?.resumeRotation ?? null });
      if (!native) return false;
      const currentPanes = await listNamedSessionPanes(this.tmux, binding.tmuxSession);
      return currentPanes.length === 1 && currentPanes[0]?.id === binding.tmuxPane
        && await readNamedSessionPid(this.tmux, binding.tmuxSession) === native.panePid;
    } catch { return false; }
  }

  /** tmux names a shell for every OpenRig launch (the launch script is `sh`), so its word alone can't say
   *  Claude is gone. With a bound pane, the process tree must show the pane's shell holding the terminal with
   *  nothing under it; Claude, or a launch script about to start it, is a slow resume. */
  private async paneReturnedToShell(binding: NodeBinding, paneCommand: string | null,
    consoleProcesses?: typeof readWindowsConsoleProcesses): Promise<boolean> {
    if (!paneCommand) return false;
    const windowsShell = /^(?:powershell|pwsh|cmd)(?:\.exe)?$/i.test(paneCommand);
    if (!windowsShell && !SHELL_COMMANDS.has(paneCommand)) return false;
    // A Windows shell label can be a live launch wrapper. The native console
    // proof below, never the label, decides whether it has no receiving child.
    // A shell that hasn't read the launch yet (a new pane's shell still running its startup files) holds the terminal
    // with nothing under it exactly as one Claude returned to does. The launch's own script, still there, tells them apart.
    if (binding.tmuxSession && this.tmux.stagedLaunchUnread?.(binding.tmuxSession)) return false;
    if (!binding.tmuxPane) return true;
    const observed = await observeClaudeDelivery({ target: binding.tmuxPane, tmux: this.tmux, listProcesses: this.listProcesses },
      { unknownKeepsIdle: false, consoleProcesses });
    return observed.state === "idle_shell";
  }

  /** Who holds the pane, by the observations already there. "another": positively something other than this launch's own
   *  start: a ready screen whose lineage failed the check (with a process list that could be read), a Claude naming
   *  another conversation, or a stable Codex. Waiting won't make any of them this launch's, and its token is not recorded
   *  as an attempt. "own": this launch's Claude. "unknown": nothing seen yet (the launch script is starting it) or a
   *  process list or required console that can't be read, whatever the screen shows. One process listing serves the Claude observations. */
  private async paneOccupant(binding: NodeBinding, looksReady: boolean,
    options: { positiveConflictOnly?: boolean; consoleProcesses?: typeof readWindowsConsoleProcesses } = {}): Promise<"own" | "another" | "unknown" | "absent"> {
    const launch = this.launchRecords(binding).get(binding.nodeId);
    if (!binding.tmuxPane || !launch) return looksReady ? "another" : "unknown";
    let rows: Awaited<ReturnType<NativeProcessLister>>;
    try { rows = await (this.listProcesses ?? (() => listNativeProcesses({ claudeLaunchPaths: launch.scriptLaunch === true, frozenExecutable: launch.executable })))(); } catch { return "unknown"; }
    if (looksReady && !this.tmux.isNativeWindows) return "another";
    let consoleUnavailable = false;
    const consoleProcesses = async (pid: number) => {
      const members = await (options.consoleProcesses ?? readWindowsConsoleProcesses)(pid).catch(() => null);
      consoleUnavailable = members === null;
      return members;
    };
    // The Codex checks below read the console through the same reader.
    const observation = { target: binding.tmuxPane, tmux: this.tmux, listProcesses: () => rows, selectedExecutable: launch.executable,
      scriptLaunch: launch.scriptLaunch, selectedScript: launch.selectedScript, consoleProcesses };
    const own = await observeClaudePaneProcess({ ...observation, expectedToken: launch.token });
    // A Claude naming this launch's conversation is its own occupant, as before #5577, whichever process it is: a changed
    // process with the same conversation isn't treated as another. An actually different conversation, Codex, and the
    // readiness and launch identity checks still decide the rest.
    if (own) return "own";
    if (consoleUnavailable) return "unknown";
    if (looksReady) return "another";
    const native = await observeClaudePaneRuntime(observation);
    if (native) {
      if (!options.positiveConflictOnly) return "another";
      // Fresh readiness keeps unidentified Claude processes unknown; strict resume callers above
      // retain their existing rule. Reuse the exact argv parser, not a best-effort token search.
      const named = claudeCommandSessionToken(native.process);
      return named !== null && named !== launch.token ? "another" : "unknown";
    }
    if (await observeCodexPaneProcess(observation)) {
      return await verifyCodexPaneProcess({ ...observation, listProcesses: this.listProcesses }) ? "another" : "unknown";
    }
    if (!options.positiveConflictOnly) return "unknown";
    const panePid = await this.tmux.getPanePid(binding.tmuxPane);
    // Missing pane identity is unavailable evidence. A Claude elsewhere in this pane's subtree
    // remains unproven, rather than absent, even if it is not a foreground candidate yet.
    return panePid && rows.some(row => row.pid === panePid) && !subtreeNamesClaudeExecutable(rows, panePid)
      ? "absent" : "unknown";
  }

  private async verifyResumeLaunch(binding: NodeBinding, launchLine?: string, opts?: { autoDrive?: boolean; fork?: { nativeId: string; typedLine?: string } }): Promise<HarnessLaunchResult> {
    const tmuxSession = binding.tmuxSession!;
    // A quick window, then a longer one only while the boot is still in progress, as the Codex adapter does it.
    // The longer one is the readiness setting less the quick window, as a number of polls counted from here; it is per
    // seat, nothing is shared across the seats of a restore. A setting no longer than the quick window adds no polls, but
    // an unresolved boot is still kept (attention_required) rather than failed.
    const pollMs = 200;
    const windowAttempts = 16;
    const checkEvery = 5;
    let attempts = windowAttempts;
    let slowStart = false;
    // #2820 item 2: the trust prompt's selection was moved from "No, exit" (once: its two options wrap), and the prompt
    // was confirmed (once: a frame drawn before Claude took the Enter still shows the prompt).
    let trustMoved = false;
    let trustEntered = false;
    // Only a "No conversation found" below this launch's typed line is this launch's (noConversationFoundOwner). An earlier
    // launch's is set aside, and the screen this launch has drawn below that line is judged instead. One that can't be
    // placed (any, while the launch is unread; one whose typed line isn't in view) keeps the wait going like a start in
    // progress, bounded as before.
    const notFoundOwner = (content: string) => noConversationFoundOwner(content,
      { typedLine: launchLine, unread: this.tmux.stagedLaunchUnread?.(tmuxSession) === true });

    const unread = () => this.tmux.stagedLaunchUnread?.(tmuxSession) === true;
    const fork = opts?.fork;
    const rejection = (content: string) => fork && claudeForkRejection(content, fork.typedLine, unread(), fork.nativeId)
      ? { claudeReopenRejected: true as const } : {};
    // Every console read of this resume: after one slow failure it asks no more.
    const consoleProcesses = latchingConsoleReader();
    const observedReady = async (content: string): Promise<HarnessLaunchResult> => {
      if (!fork?.typedLine?.trim() || unread()) return { ok: true };
      const screen = outputAfterStagedLaunch(content, fork.typedLine);
      if (screen === null) return { ok: true };
      const current = await this.assessManagedProbe(binding, null, screen, { requireCurrentLaunch: true, consoleProcesses });
      return current.status === "resumed" && !current.foregroundOnly
        ? { ok: true, claudeReopenReady: true } : { ok: true };
    };

    const occupant = (ready: boolean) => this.paneOccupant(binding, ready, { consoleProcesses });
    const assess = (command: string | null, content: string) => this.assessManagedProbe(binding, command, content, { consoleProcesses });
    for (let attempt = 0; attempt < attempts; attempt++) {
      const paneCommand = await this.tmux.getPaneCommand(tmuxSession);
      const paneContent = (await this.tmux.capturePaneContent(tmuxSession, 40)) ?? "";
      let probe = await assess(paneCommand, paneContent);
      const report = probe.code === "no_conversation_found" ? notFoundOwner(paneContent) : undefined;

      if (report?.owner === "this") {
        return {
          ok: false,
          probe: await resumeProbeEvidence(probe, paneContent, this.tmux, tmuxSession, "session"),
          error: "Claude resume failed: no conversation found for the requested session",
          recovery: "retry_fresh",
          missingConversation: true,
          ...rejection(paneContent),
        };
      }
      const drawn = report?.owner === "earlier" ? report.since : undefined;
      const screen = drawn ?? paneContent;
      if (drawn !== undefined) probe = await assess(paneCommand, drawn);
      const heldReport = probe.code === "no_conversation_found";

      // A foreground Claude alone is a running process, not a resumed conversation: keep polling for its screen or its
      // "No conversation found" through the window (and a longer wait, below), and accept it at the final read if that's
      // still all there is.
      if (probe.status === "resumed" && !probe.foregroundOnly) {
        return observedReady(paneContent);
      }

      // OPR.0.3.4.5: Claude resume-selection prompt -> attention_required,
      // never timed-out. The menu is alive and recoverable; auto-selecting
      // is governance BLOCKING. Surface evidence and exit immediately.
      if (probe.status === "attention_required") {
        return {
          ok: false,
          probe: await resumeProbeEvidence(probe, paneContent, this.tmux, tmuxSession, "session"),
          error: probe.detail,
          recovery: "attention_required",
          evidence: paneContent.split("\n").slice(-12).join("\n"),
        };
      }

      if (this.autoDriveProviderPrompts && opts?.autoDrive !== false && probe.code === "trust_gate") {
        // In the longer wait the occupant has not been looked at since the window ended: press Enter only for this launch's
        // own Claude. Anything else keeps main's result, as if the loop had ended.
        if (slowStart && await occupant(false) !== "own") {
          slowStart = false;
          break;
        }
        // #2820 item 2: Enter confirms the focused option, and Claude Code 2.1.322 opens this prompt on "No, exit". So
        // Enter goes once, and only with the focus read on "Yes, I trust this folder" of the plain prompt's two options.
        // On "No, exit" the selection moves down once (the two options wrap: a second Down would go back) and the next
        // polls wait to see the focus on "Yes". A screen with no key to send (another option set, no cursor, a focus
        // that never reaches "Yes") gets no confirmation; in the longer wait it ends at once, as without the auto-drive.
        const focus = claudeTrustPromptFocus(screen);
        const key = focus === "yes" && !trustEntered ? "Enter" : focus === "no" && !trustMoved ? "Down" : null;
        // On native Windows the occupant check can take seconds (a console read, up to 15 s). A screen that changed meanwhile
        // gets its key from the next poll, not from the one read before it.
        if (key && slowStart && this.tmux.isNativeWindows
          && ((await this.tmux.capturePaneContent(tmuxSession, 40)) ?? "") !== paneContent) {
          await this.sleep(200);
          continue;
        }
        if (!key) {
          // A prompt still being drawn (its heading, no options yet) keeps the wait, as the gated-grants backstop's does.
          if (slowStart && !trustMoved && !trustEntered && !claudeTrustPromptDrawing(screen)) {
            slowStart = false;
            break;
          }
          await this.sleep(200);
          continue;
        }
        if (key === "Enter") trustEntered = true; else trustMoved = true;
        const keyResult = await this.tmux.sendKeys(tmuxSession, [key]);
        if (!keyResult.ok) {
          return { ok: false, error: `Claude trust prompt auto-drive failed: ${keyResult.message}`,
            probe: await resumeProbeEvidence(probe, paneContent, this.tmux, tmuxSession, "session") };
        }
        await this.sleep(200);
        continue;
      }

      // Only a boot in progress (no verdict, no gate, a label that proves nothing) is worth waiting for; a real
      // gate (login, trust or MCP approval, auto-mode identity) won't clear itself.
      const booting = heldReport || probe.code === "awaiting_runtime" || probe.code === "returned_to_shell";
      // A foreground Claude alone keeps the longer wait going too, to its end, as in the quick window: a resume of a
      // missing conversation is one until it reports that and exits. It isn't a boot for the checks below, so its process
      // label never reads as a ready screen there.
      if (slowStart && !booting && !probe.foregroundOnly) {
        slowStart = false;
        break;
      }
      // A start in progress can't have drawn Claude's ready screen. One that has, with its lineage unproven, keeps
      // main's result whenever it draws: at the window's end, or at any poll of the longer wait.
      const looksReady = (attempt === windowAttempts - 1 || slowStart) && booting
        && assessNativeResumeProbe({ runtime: "claude-code", paneCommand, paneContent: screen,
          claudeAutoIdentityVerified: true, claudeResumeIdentityVerified: true }).status === "resumed";
      if (slowStart && looksReady && await occupant(true) === "another") {
        slowStart = false;
        break;
      }
      // Checked where the window ends and then about once a second of the longer wait (two listings for the shell, one for
      // the occupant), not on every poll. A shell label can't tell Claude having exited from the launch script not having
      // started it yet, and the occupant can change while we wait, so the process tree decides.
      const windowEnd = attempt === windowAttempts - 1;
      // Claude's process with nothing drawn yet gets the longer wait at the window's end too: its trust dialog can be drawn
      // after the quick window. In the longer wait it sleeps and polls (above), as it does after a boot.
      const processOnly = probe.status === "resumed" && probe.foregroundOnly === true;
      if (windowEnd ? booting || processOnly : booting && slowStart && (attempt - windowAttempts + 1) % checkEvery === 0) {
        if (await this.paneReturnedToShell(binding, await this.tmux.getPaneCommand(tmuxSession), consoleProcesses)) {
          // Provably back at its shell: the final check reports it. If it isn't by then, the seat is kept.
          if (slowStart) { attempts = attempt + 1; break; }
        } else if (await occupant(looksReady) === "another") {
          // Not this launch's start: keep main's result.
          slowStart = false;
          break;
        } else if (windowEnd) {
          // A boot in progress, or one we can't see: keep the launch past the window even when the readiness setting
          // leaves no room for more polls (1 to 3 s), so it ends as attention_required, not as the failure that loses the token.
          attempts = windowAttempts + Math.floor(Math.max(0, resolveReadinessTimeoutMs(this.readinessTimeoutMs) - windowAttempts * pollMs) / pollMs);
          slowStart = true;
        }
      }
      if (attempt < attempts - 1) {
        await this.sleep(pollMs);
      }
    }

    const finalCommand = await this.tmux.getPaneCommand(tmuxSession);
    const finalContent = (await this.tmux.capturePaneContent(tmuxSession, 40)) ?? "";
    let finalProbe = await assess(finalCommand, finalContent);
    // The last read places a missing-conversation report as the loop does.
    const finalReport = finalProbe.code === "no_conversation_found" ? notFoundOwner(finalContent) : undefined;
    const finalDrawn = finalReport?.owner === "earlier" ? finalReport.since : undefined;
    const finalScreen = finalDrawn ?? finalContent;
    if (finalDrawn !== undefined) finalProbe = await assess(finalCommand, finalDrawn);

    if (finalProbe.status === "resumed") {
      return finalProbe.foregroundOnly ? { ok: true, warnings: [CLAUDE_PROCESS_ONLY_RESUME] }
        : observedReady(finalContent);
    }
    const probeEvidence = await resumeProbeEvidence(finalProbe, finalContent, this.tmux, tmuxSession, "session");

    // A gate Claude draws once its process is up (workspace trust, project MCP approval) waits on a person, as the resume
    // adapter reads it. A different occupant keeps main's result, as below, and so does a shell that's provably back and
    // idle: the gate's text above it is what Claude left when it exited.
    // A conversation that resumed to Claude's login refusal as its latest reply (login_required) waits the same way: Claude
    // is up, and its person signs in. Its report names the refusal and leaves out the screen, whose refused turn may be the
    // seat's startup text.
    let returned: boolean | undefined;
    const returnedToShell = async () => returned ??= await this.paneReturnedToShell(binding, finalCommand, consoleProcesses);
    const signIn = finalProbe.code === "login_required";
    const gate = finalProbe.code === "trust_gate" || finalProbe.code === "mcp_gate" || signIn;
    if (finalProbe.status === "attention_required" || finalProbe.code === "claude_auto_identity_required"
      || (gate && !await returnedToShell() && await occupant(false) !== "another")) {
      const evidence = signIn ? claudeResumeSignInEvidence(finalProbe) : finalContent.split("\n").slice(-12).join("\n");
      return {
        ok: false,
        probe: probeEvidence,
        error: signIn ? claudeResumeSignInMessage(finalProbe) : finalProbe.detail,
        recovery: "attention_required",
        ...(evidence !== undefined ? { evidence } : {}),
      };
    }

    // The wait can end on the read that first shows this launch's missing-conversation report.
    if (finalReport?.owner === "this") {
      return {
        ok: false,
        probe: probeEvidence,
        error: "Claude resume failed: no conversation found for the requested session",
        recovery: "retry_fresh",
        missingConversation: true,
        ...rejection(finalContent),
      };
    }

    if (await returnedToShell()) {
      const notFound = claudeNotFoundLine(finalContent, this.launchRecords(binding).get(binding.nodeId)?.executable ?? binding.claudeExecutable);
      const lookup = notFound || !mayShowWrappedLookupRefusal(finalContent) ? null
        : claudeWrappedLookupLine((await this.tmux.capturePaneContent(tmuxSession, 40, { joinWrappedLines: true })) ?? finalContent);
      const refusal = notFound || lookup || !mayShowSideloadRefusal(finalContent) ? null
        : claudeSideloadRefusalLine((await this.tmux.capturePaneContent(tmuxSession, 40, { joinWrappedLines: true })) ?? finalContent);
      return {
        ok: false,
        probe: probeEvidence,
        error: `Claude resume failed: ${notFound ? claudeNotFoundReason(notFound) : lookup ? claudeWrappedLookupReason(lookup)
          : refusal ? claudeSideloadRefusalReason(refusal, this.sideloadPolicyFile(), binding.claudeSideload) : "pane returned to shell instead of entering Claude"}`,
        recovery: "retry_fresh",
      };
    }

    // The occupant can change after the last check in the loop, so the end of the wait looks once more, with the screen
    // judged as in the loop: a different occupant (or a ready-looking screen on a readable list) keeps main's result.
    // A report it couldn't place is judged as a start in progress, as in the loop.
    if (slowStart && (finalProbe.code === "no_conversation_found" || finalProbe.code === "awaiting_runtime" || finalProbe.code === "returned_to_shell")
      && await occupant(assessNativeResumeProbe({ runtime: "claude-code", paneCommand: finalCommand, paneContent: finalScreen,
        claudeAutoIdentityVerified: true, claudeResumeIdentityVerified: true }).status === "resumed") !== "another") {
      // Claude, or the script about to start it, may still be coming up. Keep the launch and its resume token for
      // a person (or the reconciler) rather than failing a seat that may be running. Never `resumed` from this.
      return {
        ok: false,
        error: `Claude resume did not finish within ${Math.round(attempts * pollMs / 1000)}s; Claude may still be starting, so the launch was kept`,
        probe: probeEvidence,
        recovery: "attention_required",
        // No gate and no other occupant was seen, only no proof yet: the conversation is unverified, not lost.
        resumeUnproven: true,
        evidence: finalContent.split("\n").slice(-12).join("\n"),
      };
    }
    return { ok: false, error: "Claude resume failed: timed out waiting for Claude to become active", probe: probeEvidence };
  }

  /** Copy one selected resource, preserving source modes and recording owned seat-skill files after writing. */
  /** A folder reads as present unless the filesystem can say it isn't (insideMissingFolder). */
  private readonly folderPresent = (path: string): boolean => this.fs.folderPresent?.(path) ?? true;

  /** Claude identifies subagents by frontmatter name, independently of the destination file. Keep every unique authored
   *  name and the first claimant of a duplicate; reserve later authored names before allocating a duplicate's replacement. */
  private distinctSubagentNames(entries: ProjectionEntry[], warnings: string[]): Map<ProjectionEntry, string> {
    const sources = [];
    const aliasesBySourceAndFile = new Map<string, ProjectionEntry[]>();
    for (const entry of entries) {
      if (entry.category !== "subagent") continue;
      const file = entry.fileName ?? nodePath.basename(entry.absolutePath);
      const key = JSON.stringify([entry.absolutePath, file]);
      const same = aliasesBySourceAndFile.get(key);
      if (same) { same.push(entry); continue; }
      const aliases = [entry];
      aliasesBySourceAndFile.set(key, aliases);
      try {
        const content = this.fs.readFile(entry.absolutePath);
        const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
        if (!frontmatter) continue;
        const document = parseDocument(frontmatter[1]!, { logLevel: "silent" });
        const name: unknown = document.get("name");
        // Preserve invalid or nameless files as authored; this is name allocation, not a new validation gate.
        if (document.errors.length || typeof name !== "string" || !name) continue;
        sources.push({ entry, aliases, content, frontmatter, document, name });
      } catch (error) {
        warnings.push(`${entry.effectiveId}: subagent name could not be inspected: ${(error as Error).message}`);
        // projectEntry still reads this source and reports an unreadable file in ProjectionResult.failed.
      }
    }
    const reserved = new Set(sources.map(source => source.name));
    const claimed = new Set<string>();
    const changed = new Map<ProjectionEntry, string>();
    for (const source of sources) {
      if (!claimed.has(source.name)) { claimed.add(source.name); continue; }
      const file = source.entry.fileName;
      const preferred = file ? nodePath.basename(file, nodePath.extname(file)) : projectedSubagentFile(source.entry.effectiveId, "");
      const name = unusedResourceName(preferred, candidate => reserved.has(candidate) || claimed.has(candidate));
      claimed.add(name);
      source.document.set("name", name);
      const content = `---\n${source.document.toString()}---\n${source.content.slice(source.frontmatter[0].length)}`;
      for (const alias of source.aliases) changed.set(alias, content);
    }
    return changed;
  }

  private projectEntry(entry: ProjectionEntry, binding: NodeBinding, warnings: string[], skipUnavailableFragmentSource = false, subagentContent?: string): boolean {
    const { cwd, claudeManagedBlockFile: managedBlockFile = DEFAULT_CLAUDE_MANAGED_BLOCK_FILE, seatSkillsRoot, seatSkillsRefused } = binding;
    // A seat folder this machine doesn't have isn't recreated to project into it (insideMissingFolder). A skill in the
    // seat's own skill storage lies outside it and still goes. Activity hooks are reconciled (and reported) by project().
    if (!(entry.category === "runtime_resource" && entry.resourceType === "claude_activity_hooks")) {
      const destination = entry.category === "guidance" ? nodePath.join(cwd, managedBlockFile)
        : entry.category === "runtime_resource" ? cwd : this.resolveTargetDir(entry, cwd, seatSkillsRoot);
      if (destination && insideMissingFolder(destination, cwd, this.folderPresent)) {
        warnings.push(`${entry.effectiveId}: not written, because ${cwd} doesn't exist on this machine`);
        return false;
      }
    }
    // A skipped fragment is reported skipped; it never falls through to the generic extensions copy.
    const handled = entry.category === "runtime_resource" ? this.applyRuntimeResource(entry, cwd, warnings, skipUnavailableFragmentSource) : false;
    if (handled) return handled === true;

    if (entry.category === "guidance" && entry.mergeStrategy === "managed_block") {
      const targetPath = nodePath.join(cwd, managedBlockFile);
      const content = this.fs.readFile(entry.absolutePath);
      return this.mergeGuidance(targetPath, entry.effectiveId, content, warnings, entry.absolutePath);
    }

    // HG-1.3 plugin runtime applicability filter (per DESIGN.md §5.1):
    // explicit pluginType="codex" → skip Claude projection;
    // pluginType="auto" (or unset) + no .claude-plugin/ manifest dir → skip;
    // explicit pluginType="claude" → project regardless of manifest presence.
    if (entry.category === "plugin" && !this.pluginAppliesToClaude(entry)) {
      return false;
    }

    const targetDir = this.resolveTargetDir(entry, cwd, seatSkillsRoot);
    if (!targetDir) return true;
    // OPR.0.7.0.13: never write through a link out of the seat's storage.
    // A refused seat storage refuses every skill meant for it, named; otherwise each destination is checked.
    const refusal = seatSkillsRoot && entry.category === "skill"
      ? seatSkillsRefused ?? seatSkillWriteRefusal(seatSkillsRoot, nodePath.join(targetDir, "SKILL.md")) : undefined;
    if (refusal) { warnings.push(`${entry.effectiveId}: ${refusal}`); return false; }

    const readBytes = this.fs.readBytes?.bind(this.fs);
    if (!readBytes) throw new Error("Resource projection needs a byte-preserving filesystem reader");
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

    // OPR.0.7.0.13: destinations refused below (a link on the way); an entry with any is reported incomplete, not projected.
    const notProjected: string[] = [];
    // OPR.0.7.0.13: a skill written to the seat's own storage is recorded (hash and source), identical copies too,
    // so `rig down` removes only what OpenRig wrote and a restore can put it back.
    const record = seatSkillsRoot && entry.category === "skill"
      ? (dest: string, src: string, content: Buffer) => recordSeatSkillWrite(seatSkillsRoot, dest, src, content)
      : () => {};
    if (isDir && this.fs.listFiles) {
      // Directory-shaped: recursive copy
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
        this.fs.mkdirp(nodePath.dirname(dest));
        this.fs.copyFile(src, dest);
        this.preserveMode(src, dest);
        record(dest, src, content);
      }
      // Copied whole: a file its source gains later makes the copy behind it (seatSkillsBehindSource).
      if (seatSkillsRoot && entry.category === "skill" && notProjected.length === 0) recordSeatSkillFolderCopied(seatSkillsRoot, targetDir, entry.absolutePath);
      const pluginLoss = seatSkillsRefused ? seatPluginSkillsLossNote(entry.effectiveId, skippedPluginSkills, seatSkillsRefused) : undefined;
      if (pluginLoss) warnings.push(pluginLoss);
    } else {
      // File-shaped: single file copy (subagents, hooks as YAML files)
      const destFile = nodePath.join(targetDir, entry.fileName ?? nodePath.basename(entry.absolutePath));
      const refusedFile = seatSkillsRoot && entry.category === "skill" ? seatSkillWriteRefusal(seatSkillsRoot, destFile) : undefined;
      if (refusedFile) { warnings.push(`${entry.effectiveId}: ${refusedFile}`); return false; }
      const content = subagentContent === undefined ? readBytes(entry.absolutePath) : Buffer.from(subagentContent);
      if (this.fs.exists(destFile) && hashContent(content) === hashContent(readBytes(destFile))) {
        this.preserveMode(entry.absolutePath, destFile);
        record(destFile, entry.absolutePath, content);
        return true;
      }
      if (subagentContent === undefined) this.fs.copyFile(entry.absolutePath, destFile);
      else this.fs.writeFile(destFile, subagentContent);
      this.preserveMode(entry.absolutePath, destFile);
      record(destFile, entry.absolutePath, content);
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

  private pluginAppliesToClaude(entry: ProjectionEntry): boolean {
    const explicit = entry.pluginType ?? "auto";
    if (explicit === "claude") return true;
    if (explicit === "codex") return false;
    // auto: detect via .claude-plugin/plugin.json presence in the source tree
    return this.fs.exists(nodePath.join(entry.absolutePath, ".claude-plugin", "plugin.json"));
  }

  private resolveTargetDir(entry: ProjectionEntry, cwd: string, seatSkillsRoot?: string): string | null {
    switch (entry.category) {
      case "skill": return resourceDirectoryPath(seatSkillsRoot ?? nodePath.join(cwd, ".claude", "skills"), entry.effectiveId);
      case "guidance": return null; // handled via merge
      case "subagent": return nodePath.join(cwd, ".claude", "agents");
      case "plugin": return resourceDirectoryPath(nodePath.join(cwd, ".claude", "plugins"), entry.effectiveId);
      case "runtime_resource": return resourceDirectoryPath(nodePath.join(cwd, ".claude", "extensions"), entry.effectiveId);
      default: return null;
    }
  }

  /** true when applied, "skipped" when handled but not applied, false when this isn't a resource it handles. */
  private applyRuntimeResource(entry: ProjectionEntry, cwd: string, warnings: string[], skipUnavailableFragmentSource: boolean): boolean | "skipped" {
    switch (entry.resourceType) {
      case "claude_settings_fragment":
      case "claude_mcp_fragment":
        return this.mergeJsonFragment(entry.absolutePath, claudeFragmentTarget(cwd, entry.resourceType), entry.resourceType,
          warnings, skipUnavailableFragmentSource) || "skipped";
      case "claude_activity_hooks":
        // Handled (no generic .claude/extensions copy): the relay asset is
        // delivered + the settings hooks reconciled by reconcileClaudeActivityHooks
        // off the always-run project() seam, not by per-entry projection.
        return true;
      default:
        return false;
    }
  }

  /** Merge a JSON fragment into a project file. An existing target that can't be read, is read-only, or isn't a JSON
   *  object (it doesn't parse, or it holds an array or a single value), belongs to its owner: it's left as it is,
   *  nothing is merged, and a warning says so. Returns whether the fragment was applied. */
  private mergeJsonFragment(sourcePath: string, targetPath: string, type: ClaudeJsonFragmentType, warnings: string[], skipUnavailableSource: boolean): boolean {
    let fragment: Record<string, unknown>;
    try {
      fragment = this.readJsonObjectStrict(sourcePath);
    } catch (error) {
      if (!skipUnavailableSource) throw error;
      warnings.push(`Kept ${targetPath} as it is. The saved Claude fragment source at ${sourcePath} was not a readable JSON object.`);
      return false;
    }
    // The reasons are fixed text: a parser message can quote the file's content.
    const leave = (reason: string) => {
      warnings.push(`Left ${targetPath} as it is: ${reason}. The fragment ${sourcePath} wasn't applied; once the file is fixed, the next fresh launch applies it (resuming or restoring the session doesn't).`);
      return false;
    };
    const existed = this.fs.exists(targetPath);
    let existing: Record<string, unknown> = {};
    if (existed) {
      let text: string;
      try { text = this.fs.readFile(targetPath); } catch { return leave("it couldn't be read"); }
      if (text.trim() !== "") {
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { return leave("it isn't valid JSON"); }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return leave(`it holds ${Array.isArray(parsed) ? "a JSON array" : parsed === null ? "JSON null" : `a JSON ${typeof parsed}`}, not an object`);
        }
        existing = parsed as Record<string, unknown>;
      }
      if (this.hasReadOnlyMode(targetPath)) return leave("it is read-only");
    }
    const merged = mergeJsonObjects(existing, fragment);
    if (!existed) this.fs.mkdirp(nodePath.dirname(targetPath));
    try {
      this.fs.writeFile(targetPath, JSON.stringify(merged, null, 2));
    } catch (error) {
      if (existed && isReadOnlyFileError(error)) return leave("it is read-only");
      throw error;
    }
    this.recordFragmentProjection(targetPath, fragmentRecordContent(type, merged), warnings);
    return true;
  }

  private hasReadOnlyMode(path: string): boolean {
    if (!this.fs.statMode) return false;
    try {
      return isReadOnlyMode(this.fs.statMode(path));
    } catch {
      return false;
    }
  }

  private recordFragmentProjection(target: string, content: string, warnings: string[]): void {
    try { this.recordProjection(target, content); }
    catch { warnings.push(`Claude fragments for ${target}: OpenRig couldn't save the projection record for the next refresh.`); }
  }

  /**
   * Merge a managed block into the target guidance file. Returns `true` when
   * the merge happened, `false` when intentionally skipped (currently only the
   * `rig-role` case — see comment). Callers propagate the skip signal so
   * ProjectionResult and StartupDeliveryResult report honest counts instead
   * of claiming a merge that never landed.
   */
  private mergeGuidance(targetPath: string, blockId: string, content: string, warnings: string[], sourcePath?: string): boolean {
    // The `rig-role` managed block is authored per seat but delivered through a
    // projection path that pairs (target-file × spec) without seat correlation,
    // so multiple pod-mates' role bodies collide into one CLAUDE.md. The fix
    // is to route per-seat content through the `send_text` startup path
    // instead, which preserves seat identity. Here we refuse the merge loudly
    // so the collision can't land silently. See ADR-0006.
    if (isPerSeatRoleGuidance(blockId, sourcePath)) {
      console.log(
        `[openrig] skip: effectiveId is ${blockId}, a seat's own role; per-seat delivery via send_text path required (target=${targetPath})`
      );
      const warning = perSeatRoleSkipWarning(blockId, targetPath);
      if (warning) warnings.push(warning);
      return false;
    }
    // #2456: a block a person edited since OpenRig wrote it is kept and named, not counted as merged.
    return writeManagedGuidanceBlock(this.fs, targetPath, blockId, content, {
      records: this.managedBlockRecords, sourcePath, warnings,
      replaceBlockIds: blockId === "openrig-start.md" ? ["using-openrig.md"] : [],
    });
  }

  private detectDeliveryHint(path: string, content: string, orientation?: string): "guidance_merge" | "skill_install" | "send_text" {
    return resolveConcreteHint(path, content, orientation);
  }

  private provisionManagedBootstrap(binding: { nodeId?: string; cwd?: string | null; tmuxSession?: string | null; permissionMode?: NodeBinding["permissionMode"]; accountHome?: string | null }): void {
    // OPR.0.4.8.2 agnostic rip-out: provisionRigPermissions (C2) removed — OpenRig no longer
    // authors any config-file permission policy. Trust/onboarding (C3/C4) are neutral plumbing, kept.
    const home = this.fs.homedir ?? (typeof process !== "undefined" ? process.env.HOME : undefined);
    const accountHome = binding.accountHome !== undefined ? binding.accountHome
      : binding.nodeId ? this.claudeManagedLaunch?.accountHome(binding.nodeId) : undefined;
    // Match launchHarness: an explicit permission mode exports the selected home to the child, so
    // only that home is provisioned.
    const managed = binding.permissionMode !== undefined ? this.claudeManagedLaunch : undefined;
    const cwd = binding.cwd === undefined && managed && binding.nodeId
      ? managed.boundCwd(binding.nodeId) : binding.cwd;
    const statePaths: string[] = [];
    const failures: string[] = [];
    if (managed) {
      // The seat's own home when it declares one (member or rig `env:`), else the daemon's.
      if (cwd) statePaths.push(managed.configPaths(cwd, binding.nodeId, accountHome).statePath);
    } else {
      if (!accountHome && home) statePaths.push(nodePath.join(home, ".claude.json"));
      // Without an isolated account home, a classic seat inherits the tmux server's
      // environment, not the daemon's, so the bootstrap cannot see which home that child reads.
      // When the seat's own `env:` or the daemon selects CLAUDE_CONFIG_DIR, provision that home too. This deliberately
      // replaces #565's rule that classic bootstrap writes exactly one file and leaves the
      // selected home untouched: a child that inherits the daemon's selection read neither.
      try {
        const selectedCwd = cwd ?? (binding.nodeId ? this.claudeManagedLaunch?.boundCwd(binding.nodeId) : undefined);
        const selected = selectedCwd ? this.claudeManagedLaunch?.selectedStatePath(selectedCwd, binding.nodeId, accountHome) : undefined;
        if (selected && !statePaths.includes(selected)) statePaths.push(selected);
      } catch (err) {
        failures.push((err as Error).message);
      }
    }
    // Each file is merged on its own: unmergeable state in one is preserved and reported,
    // and never stops the other from being provisioned.
    for (const statePath of statePaths) {
      try {
        this.provisionClaudeState(statePath, cwd);
      } catch (err) {
        failures.push(`${statePath}: ${(err as Error).message}`);
      }
    }
    if (failures.length > 0) throw new Error(failures.join("; "));
  }

  private provisionClaudeState(statePath: string, cwd: string | null | undefined): void {
    // Preserve every existing field. Unreadable/malformed/non-object state is
    // left untouched and reported through the caller's best-effort bootstrap boundary.
    const state = this.fs.exists(statePath) ? this.readJsonObjectStrict(statePath) : {};
    // Running Claude processes read and write this file, so it is rewritten only when a flag is
    // missing: an already-provisioned file (every relaunch, resume and post-launch delivery) is left alone.
    let changed = false;
    if (cwd) {
      const projects = this.readJsonObjectField(state, "projects");
      if (Object.hasOwn(state, "projects") && projects !== state["projects"]) throw new Error("Claude bootstrap projects must be a JSON object; existing state preserved.");
      for (const trustKey of this.workspaceTrustKeys(cwd, projects)) {
        const projectState = this.readJsonObjectField(projects, trustKey);
        if (Object.hasOwn(projects, trustKey) && projectState !== projects[trustKey]) throw new Error("Claude bootstrap project state must be a JSON object; existing state preserved.");
        if (projectState["hasTrustDialogAccepted"] === true) continue;
        projectState["hasTrustDialogAccepted"] = true;
        projects[trustKey] = projectState;
        changed = true;
      }
      state["projects"] = projects;
    }
    if (state["hasCompletedOnboarding"] !== true) {
      state["hasCompletedOnboarding"] = true;
      changed = true;
    }
    if (!changed) return;
    this.fs.mkdirp(nodePath.dirname(statePath));
    this.fs.writeFile(statePath, JSON.stringify(state, null, 2));
  }

  // OPR.0.4.8.2 agnostic rip-out: the CONVENIENCE_BASELINE (global `Bash(rig:*)` allow) and its
  // provisionRigPermissions writer (assessment row C2 — wrote into ~/.claude/settings.json with an
  // `_openrig_provenance` marker) are DELETED. OpenRig no longer authors any config-file permission
  // policy; the harness-native permission surface is the control surface. Existing provenance-marked
  // user files are NOT retro-scrubbed — the new code simply never touches settings.json.

  private workspaceTrustKeys(cwd: string, projects: Record<string, unknown>): string[] {
    const resolved = nodePath.resolve(cwd);
    const keys = new Set<string>([resolved]);
    try {
      keys.add(fs.realpathSync.native(cwd));
    } catch {
      // Best-effort only — non-existent test paths can still use the resolved input.
    }
    // #2820: Claude Code's strict trust check (the "Quick safety check" for tracked permissions.allow) reads only the
    // canonical git root of the cwd, so a seat below that root also needs the root trusted. Never an ancestor above it.
    const gitRoot = claudeStrictTrustRoot(cwd);
    if (gitRoot) keys.add(gitRoot);
    // Both C:/ and c:/ keys have been observed in Claude's Windows state.
    if (process.platform === "win32") {
      const lowerDrive = /^[a-z]:/.test(resolved);
      const addSlashKey = (key: string) => {
        if (!Object.hasOwn(projects, key) || isPlainObject(projects[key])) keys.add(key);
      };
      for (const key of Array.from(keys)) {
        const forward = key.replaceAll("\\", "/");
        const lower = forward.replace(/^[A-Z]:\//, drive => drive.toLowerCase());
        const upper = forward.replace(/^[a-z]:\//, drive => drive.toUpperCase());
        const [primary, alternate] = lowerDrive ? [lower, upper] : [upper, lower];
        addSlashKey(primary);
        // Don't create the alternate if the trusted spelling matches the launch drive's case.
        if (this.readJsonObjectField(projects, primary).hasTrustDialogAccepted !== true) addSlashKey(alternate);
      }
    }
    return Array.from(keys);
  }

  private readJsonObjectStrict(path: string): Record<string, unknown> {
    const parsed = JSON.parse(this.fs.readFile(path));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new Error(`${path} must be a JSON object`);
  }

  private readJsonObjectField(source: Record<string, unknown>, key: string): Record<string, unknown> {
    const value = source[key];
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  }

  // OPR.0.4.8.2 rip-out: readStringArray removed — its only caller was provisionRigPermissions (C2).

  /**
   * Best-effort: provision the OpenRig context collector for managed Claude sessions.
   * Keeps the collector script in instance state and merges status line config into .claude/settings.local.json.
   * Idempotent: safe to call multiple times (merge preserves existing settings). A user's own
   * status line command (anything but the exact command written below), or a file that does not
   * parse, is left as it is. The collector then never runs for that seat. While a valid sidecar
   * from an earlier collector is retained, context usage (shown as stale once it ages) and Claude
   * resume-token capture keep using it. That sidecar's session id may belong to an earlier Claude
   * session, so capture can record an older session id for such a seat. Once none exists:
   * - context usage reads unknown (`missing_sidecar`);
   * - resume-token capture at adoption or handover is skipped (`missing_sidecar`);
   * - its provider-usage row is an explicit unknown (`no_statusline_cache_yet`) unless an earlier
   *   cache for that seat is retained.
   * The read-modify-write below is not safe against a concurrent writer of the same file.
   */
  private provisionContextCollector(binding: { nodeId?: string; cwd?: string | null; tmuxSession?: string | null }): void {
    if (!this.stateDir || !this.collectorAssetPath || !binding.cwd) return;
    // A seat folder this machine doesn't have isn't recreated to hold the collector (insideMissingFolder); this runs on
    // every context poll, so it says nothing: the restore names the missing folder once.
    if (insideMissingFolder(binding.cwd, binding.cwd, this.folderPresent)) return;
    const collectorDest = this.stageContextCollector();
    if (!collectorDest) return;
    const contextDir = contextUsageDirectory(this.stateDir);
    const providerUsageDir = providerUsageDirectory(this.stateDir);

    // 2. Merge status line config into .claude/settings.local.json
    const settingsPath = nodePath.join(binding.cwd, ".claude", "settings.local.json");
    this.fs.mkdirp(nodePath.dirname(settingsPath));

    // The seat cwd can be a shared repo whose project-local settings other sessions read (#421).
    // Like the activity hooks, never clobber text we cannot parse, nor valid JSON that isn't an
    // object (for example `[]`): the status line isn't installed there. An empty file holds no
    // settings and is treated as `{}`.
    let existing: Record<string, unknown> = {};
    if (this.fs.exists(settingsPath)) {
      const text = this.fs.readFile(settingsPath);
      if (text.trim() !== "") {
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { return; }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
        existing = parsed as Record<string, unknown>;
      }
    }
    const statusLine = typeof existing["statusLine"] === "object" && existing["statusLine"] !== null
      ? existing["statusLine"] as Record<string, unknown> : {};
    // A user's own status line command wins; only OpenRig's collector command is installed or refreshed.
    // If this command's shape changes, keep the old shape recognised in isOwnedCollectorCommand, or
    // seats holding it will never be refreshed.
    const collectorCmd = managedClaudeNodeCommand(this.nodeExecutable, collectorDest, contextDir, providerUsageDir);
    const current = statusLine["command"];
    if (typeof current === "string" && current.trim() !== "" && current !== collectorCmd && !isOwnedCollectorCommand(current)) return;
    // Already installed as wanted: no write. Compared by value, so another writer's key order or spacing isn't a
    // change. This avoids rewriting on every poll; it doesn't make a needed write safe against a concurrent writer.
    if (statusLine["type"] === "command" && current === collectorCmd) return;

    existing["statusLine"] = { ...statusLine, type: "command", command: collectorCmd };

    this.fs.writeFile(settingsPath, JSON.stringify(existing, null, 2));
    removeRepointedLegacyCollector(binding.cwd, current, (path) => this.isSharedLegacyCollector(binding.cwd!, path, binding.nodeId));
  }

  stageContextCollector(): string | undefined {
    if (!this.stateDir || !this.collectorAssetPath) return undefined;
    const dest = contextCollectorPath(this.stateDir);
    try {
      const shipped = this.fs.readFile(this.collectorAssetPath);
      const matches = () => {
        try {
          return (!this.fs.regularFileSize || this.fs.regularFileSize(dest) === Buffer.byteLength(shipped))
            && this.fs.readFile(dest) === shipped;
        } catch { return false; }
      };
      this.fs.mkdirp(contextUsageDirectory(this.stateDir));
      this.fs.mkdirp(providerUsageDirectory(this.stateDir));
      if (!matches()) {
        this.fs.mkdirp(nodePath.dirname(dest));
        this.fs.copyFile(this.collectorAssetPath, dest, { atomicOnly: true });
        if (!matches()) return undefined;
      }
      return dest;
    } catch { return undefined; }
  }

  private stageActivityRelay(relayDest: string): void {
    this.fs.mkdirp(nodePath.dirname(relayDest));
    // Sibling seats share this relay. Do not truncate identical bytes while a hook reads it.
    if (!this.fs.exists(relayDest) || this.fs.readFile(relayDest) !== this.fs.readFile(this.activityRelayPath!)) {
      this.fs.copyFile(this.activityRelayPath!, relayDest);
    }
    this.preserveMode(this.activityRelayPath!, relayDest);
    const descriptorSource = nodePath.join(nodePath.dirname(this.activityRelayPath!), "permission-stop-descriptor.cjs");
    const descriptorDest = nodePath.join(nodePath.dirname(relayDest), "permission-stop-descriptor.cjs");
    try {
      if (this.fs.exists(descriptorSource)
        && (!this.fs.exists(descriptorDest) || this.fs.readFile(descriptorDest) !== this.fs.readFile(descriptorSource))) {
        this.fs.copyFile(descriptorSource, descriptorDest);
        this.preserveMode(descriptorSource, descriptorDest);
      }
    } catch { /* Formatter unavailable: the relay withholds details; existing hooks remain deliverable. */ }
  }

  /**
   * Reconcile the OpenRig-managed activity-relay hooks in `.claude/settings.local.json`
   * to the desired `enabled` state, driven ONCE from the always-run `project()` seam.
   *
   * ENABLE (only when the relay SOURCE is readable): deliver `activity-relay.cjs` →
   * the configured instance state directory (mode preserved, 0755 from the source asset) and upsert
   * the owned command for each relay event DERIVED from the canonical claude.json manifest
   * (compaction hooks excluded). If the source is missing, deliver NOTHING (no dangling
   * commands) and report `sourceMissing` so the caller can surface a warning + not claim
   * projection. DISABLE: strip owned entries and prune emptied containers.
   *
   * Ownership is the exact generated Node-command shape (legacy or pinned interpreter), so a stale/changed
   * absolute prefix is replaced (never duplicated) while a user command that merely CONTAINS
   * the path is preserved. Fail-closed: a settings file we cannot parse is left byte-for-byte
   * untouched. Not `mergeJsonFragment` (additive union-by-key can't strip on disable).
   */
  private reconcileClaudeActivityHooks(cwd: string, enabled: boolean): ActivityHookOutcome {
    // A seat folder this machine doesn't have isn't recreated to hold the hooks (insideMissingFolder): nothing is delivered.
    if (insideMissingFolder(cwd, cwd, this.folderPresent)) {
      return { changed: false, delivered: false, sourceMissing: false, manifestUnavailable: false, settingsUnparseable: false, folderMissing: true };
    }
    const relayDest = claudeActivityRelayPath(this.stateDir ?? undefined);
    const ownedCmd = managedClaudeNodeCommand(this.nodeExecutable, relayDest);
    const settingsPath = nodePath.join(cwd, ".claude", "settings.local.json");

    // PREVALIDATE BEFORE ANY MUTATION using the SHARED delivery validation (same gate
    // preflight uses — one parser, no drift). Enable is deliverable ONLY when BOTH the relay
    // source AND a nonempty canonical event set resolve. If enable is requested but not
    // deliverable (missing relay, or a missing/malformed/zero-relay-event manifest), do
    // NOTHING — no strip, no copy, no write — so existing managed hooks + settings bytes
    // are preserved and the resource is NOT claimed delivered/projected (⇒ warn + skip).
    const delivery = validateClaudeActivityHookDelivery(this.fs, this.activityRelayPath, this.claudeHooksManifestPath);
    const derivedEvents = delivery.events;
    const deliverable = enabled && delivery.deliverable;
    if (enabled && !deliverable) {
      return {
        changed: false, delivered: false,
        sourceMissing: !delivery.relaySourceOk,
        manifestUnavailable: delivery.relaySourceOk && delivery.events.length === 0,
        settingsUnparseable: false,
      };
    }

    const settingsExisted = this.fs.exists(settingsPath);
    // Fail closed: never clobber a settings file we cannot parse — preserve its bytes.
    let settings: Record<string, unknown>;
    if (settingsExisted) {
      try { settings = this.readJsonObjectStrict(settingsPath); }
      catch { return { changed: false, delivered: false, sourceMissing: false, manifestUnavailable: false, settingsUnparseable: true }; }
    } else {
      settings = {};
    }

    const hooks = this.readJsonObjectField(settings, "hooks");

    // 1. Strip OpenRig-owned relay entries (EXACT node-command shape) from all events;
    //    prune emptied groups + events. User-authored hooks are untouched.
    let changed = stripOwnedRelayHooks(hooks);

    // 2. Deliverable enable: copy the relay asset + upsert the owned entry for each
    //    PREVALIDATED relay event (derived from the canonical manifest above).
    if (deliverable) {
      this.stageActivityRelay(relayDest);
      for (const { event, timeout } of derivedEvents) {
        const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
        const hook: Record<string, unknown> = { type: "command", command: ownedCmd };
        if (process.platform === "win32") hook["shell"] = "powershell";
        if (typeof timeout === "number") hook["timeout"] = timeout;
        groups.push({ hooks: [hook] });
        hooks[event] = groups;
        changed = true;
      }
    }

    // 3. Persist only when something changed (never touch an unchanged / never-managed file).
    if (!changed) return { changed: false, delivered: deliverable, sourceMissing: false, manifestUnavailable: false, settingsUnparseable: false };
    if (Object.keys(hooks).length > 0) settings["hooks"] = hooks;
    else delete settings["hooks"];
    this.fs.mkdirp(nodePath.dirname(settingsPath));
    this.fs.writeFile(settingsPath, JSON.stringify(settings, null, 2));
    return { changed: true, delivered: deliverable, sourceMissing: false, manifestUnavailable: false, settingsUnparseable: false };
  }

}

interface ActivityHookOutcome {
  /** A write happened (owned entries added or stripped). */
  changed: boolean;
  /** Enable succeeded — relay + hooks were actually delivered (stays PROJECTED). */
  delivered: boolean;
  /** Enable requested but the relay source was absent — nothing delivered (⇒ warn + skip). */
  sourceMissing: boolean;
  /** Enable requested, relay present, but the canonical manifest was missing/malformed/
   *  yielded zero relay events — nothing delivered, existing managed hooks preserved (⇒ warn + skip). */
  manifestUnavailable: boolean;
  /** Fail-closed: an unparseable settings file was preserved untouched. */
  settingsUnparseable: boolean;
  /** The seat's folder isn't on this machine, so nothing was written (warn and skip). */
  folderMissing?: boolean;
}

function hashContent(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export class ReadOnlyFragmentTargetError extends Error {
  readonly code: string;
  constructor(code: string, target: string) {
    super(`Fragment target is read-only (${code}): ${target}`);
    this.name = "ReadOnlyFragmentTargetError";
    this.code = code;
  }
}

function isReadOnlyFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === "EACCES" || code === "EPERM" || code === "EROFS";
}

function isReadOnlyMode(mode: number): boolean {
  return (mode & 0o222) === 0;
}

function assertWritableFragmentTarget(target: string, stat: fs.Stats): void {
  try {
    fs.accessSync(target, fs.constants.W_OK);
  } catch (error) {
    if (isReadOnlyFileError(error)) {
      throw new ReadOnlyFragmentTargetError((error as NodeJS.ErrnoException).code!, target);
    }
    throw error;
  }
  if (isReadOnlyMode(stat.mode)) throw new ReadOnlyFragmentTargetError("EACCES", target);
}

function claudeFragmentTarget(cwd: string, type: ClaudeJsonFragmentType): string {
  return nodePath.resolve(cwd, type === "claude_mcp_fragment" ? ".mcp.json" : ".claude/settings.local.json");
}

/** Leave the old bytes intact if preparing the replacement fails or the target changed while we prepared it. */
export function replaceClaudeFragment(path: string, content: string, previous: string | null, cwd: string): void {
  const directory = fs.realpathSync.native(nodePath.dirname(path));
  const relative = nodePath.relative(fs.realpathSync.native(cwd), directory);
  if (relative === ".." || relative.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(relative)) {
    throw new Error("Fragment target is outside the seat's working folder");
  }
  const target = nodePath.join(directory, nodePath.basename(path));
  const previousFile = fs.lstatSync(target, { throwIfNoEntry: false });
  if (previousFile && (!previousFile.isFile() || previousFile.nlink !== 1)) throw new Error("Fragment target is not a private regular file");
  // Refuse to replace a read-only target before staging: POSIX rename(2) in a writable directory would otherwise
  // clobber a 0444 file, a root daemon passes access(W_OK) on 0444, and a read-only bind mount would stage and
  // delete a temp file before failing with EBUSY.
  if (previousFile) assertWritableFragmentTarget(target, previousFile);
  const temporary = nodePath.join(directory, `.openrig-fragment-${randomUUID()}`);
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, "utf8");
      if (previousFile) fs.fchmodSync(fd, previousFile.mode & 0o777);
    } finally { fs.closeSync(fd); }
    const current = fs.lstatSync(target, { throwIfNoEntry: false });
    if (previousFile?.dev !== current?.dev || previousFile?.ino !== current?.ino
        || (current ? fs.readFileSync(target, "utf8") : null) !== previous) {
      throw new Error("Fragment target changed before replacement");
    }
    if (current) {
      assertWritableFragmentTarget(target, current);
      if (previousFile && previousFile.mode !== current.mode) {
        throw new Error("Fragment target changed before replacement");
      }
    }
    // Best-effort: the check and rename are separate operations, so an external edit or chmod between them can still race.
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* The original error explains why the refresh failed. */ }
    throw error;
  }
}

/** These settings are reconciled by launch and removed by down, independently of fragment projection. */
function fragmentRecordContent(type: ClaudeJsonFragmentType, value: Record<string, unknown>): string {
  const content = type === "claude_settings_fragment" ? structuredClone(value) : value;
  if (type === "claude_settings_fragment") removeOwnedClaudeSettings(content);
  return JSON.stringify(content, (_key, item: unknown) =>
    isPlainObject(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

/** With no recorded projection, only add values. An overlapping value is the user's until proven otherwise. */
function keepsExistingJson(existing: unknown, next: unknown): boolean {
  if (isPlainObject(existing) && isPlainObject(next)) {
    return Object.entries(existing).every(([key, value]) => Object.hasOwn(next, key) && keepsExistingJson(value, next[key]));
  }
  if (Array.isArray(existing) && Array.isArray(next)) {
    return existing.length <= next.length && existing.every((value, index) => keepsExistingJson(value, next[index]));
  }
  return Object.is(existing, next);
}

function mergeJsonObjects(base: Record<string, unknown>, fragment: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(fragment)) {
    merged[key] = mergeJsonValue(merged[key], value);
  }
  return merged;
}

function mergeJsonValue(base: unknown, fragment: unknown): unknown {
  if (isPlainObject(base) && isPlainObject(fragment)) {
    return mergeJsonObjects(base, fragment);
  }
  if (Array.isArray(base) && Array.isArray(fragment)) {
    return mergeJsonArrays(base, fragment);
  }
  return fragment;
}

function mergeJsonArrays(base: unknown[], fragment: unknown[]): unknown[] {
  const result = [...base];
  const seen = new Set(base.map(stableJsonKey));
  for (const item of fragment) {
    const key = stableJsonKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableJsonKey(value: unknown): string {
  if (!isPlainObject(value)) return JSON.stringify(value);
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = value[key];
  }
  return JSON.stringify(sorted);
}

// ── OPR.0.5.5.19 A5 — the Claude self-report rung (r3): sessions/<pid>.json ──
// Claude Code's OWN status registry (since v2.1.139): one JSON file per live process
// under <configDir>/sessions/, carrying {name, status: busy|idle|shell|waiting,
// statusUpdatedAt, ...} and, on the versions seen here, its own `pid`. Self-reported truth,
// SELF-DATED (statusUpdatedAt) — the research doc's top rung. The seat's file is the one for
// its verified native PID when the identity reconciler has one (verifiedSelfReportPid);
// otherwise it's matched by `name`, the conversation title, which OpenRig's launch sets to the
// seat's session name with `--name` and `/rename` changes.
// UNDOCUMENTED INTERNAL: any read/parse/shape failure returns null — the ladder falls
// to the next rung, NEVER errors (SPEC mini-req 2a).

export interface ClaudeSelfReportRead {
  listFiles(dir: string): string[];
  readFile(path: string): string;
  /** Whether a process with this PID is running. Default: signal 0 (a process we may not signal still exists). */
  isAlive?(pid: number): boolean;
  /** When the file was last written (ms). Default: its stat. Binds a PID's file to the process that holds the PID now. */
  mtimeMs?(path: string): number;
  /** The file's bytes and its write time read through one open descriptor (as readClaudePidSessionId reads), so a report
   *  that replaces the file between two path reads can't pair its new time with the old bytes. Preferred when present. */
  readWithStat?(path: string): { text: string; mtimeMs: number };
}

const defaultSelfReportRead: ClaudeSelfReportRead = {
  listFiles: (dir) => fs.readdirSync(dir),
  readFile: (p) => fs.readFileSync(p, "utf8"),
  isAlive: (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } },
  mtimeMs: (p) => fs.statSync(p).mtimeMs,
  readWithStat: (p) => {
    const fd = fs.openSync(p, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("not a session file");
      return { text: fs.readFileSync(fd, "utf8"), mtimeMs: stat.mtimeMs };
    } finally { fs.closeSync(fd); }
  },
};

/** The seat's verified native Claude PID for the self-report read: only from a verified verdict for this same session.
 *  It names the last verified process, until the next completed reconciliation. The reconciler polls every 5 s but runs
 *  one pass at a time, so a slow pass leaves the stored verdict older than that. With the same verdict's start time
 *  (`pidStartedAt`), the reader binds the file to the process: written at or after that start. A dialog's `waiting` holds
 *  a send only after the send gate also finds that PID with that start in fresh process reads before and after it. */
export function verifiedSelfReportPid(verdict: SeatIdentityVerdict | null | undefined, sessionName: string): number | undefined {
  return verdict?.verdict === "verified" && verdict.sessionName === sessionName ? verdict.evidence.observedPid ?? undefined : undefined;
}

/** Whether a Claude dialog holds a send, bracketed by fresh process reads: the verified PID holds the verdict's own start
 *  time in a census before `owns` is asked and in another after, so a reused PID's leftover `waiting` file can't hold a
 *  send. Anything unread or different is false: unknown still delivers. */
export async function claudeDialogHeldByCurrentProcess(input: {
  pid: number | undefined;
  startedAt: string | undefined;
  /** A census that begins now (readProcessTableCensusNow), not a shared read already in flight. */
  census: () => Promise<Array<{ pid: number; startedAt?: string }>>;
  owns: () => boolean;
  /** The seat's verified identity as it stands now (the PID and start `owns` reads by). Read after each census: when it no
   *  longer names this PID with this start, the report `owns` reads isn't the process the censuses checked, so nothing holds. */
  identity?: () => { pid: number | undefined; startedAt: string | undefined };
  /** Each census's deadline: one that hasn't answered by then (or fails) counts as unread, so the send goes ahead. */
  censusTimeoutMs?: number;
}): Promise<boolean> {
  const { pid, startedAt } = input;
  if (pid === undefined || !startedAt || Number.isNaN(Date.parse(startedAt))) return false;
  // The in-memory check first: an ordinary send to a seat with no dialog reported runs no process read.
  if (!input.owns()) return false;
  const deadline = input.censusTimeoutMs ?? 1_000;
  const current = async () => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), deadline); timer.unref?.(); });
    try {
      const rows = await Promise.race([input.census(), late]);
      if (!rows) return false; // late: unread, and a later answer is ignored
      const row = rows.find((r) => r.pid === pid);
      return !!row?.startedAt && Date.parse(row.startedAt) === Date.parse(startedAt);
    } finally { clearTimeout(timer); }
  };
  const same = () => {
    if (!input.identity) return true;
    const now = input.identity();
    return now.pid === pid && !!now.startedAt && Date.parse(now.startedAt) === Date.parse(startedAt);
  };
  // Bracketed: the verified process holds the PID before and after a fresh read of its report, and the identity `owns` reads
  // by is still that process after each wait. The report is read again last: a clear that arrived during the second census
  // ends the hold.
  try { return await current() && same() && input.owns() && await current() && same() && input.owns(); } catch { return false; }
}

/** Read the freshest self-report for `sessionName` as ladder evidence, or null.
 *  Mapping: busy→working; idle→idle-at-prompt; shell→idle-at-prompt (turn over, a
 *  background shell lives — the omnigent-proven mapping) plus backgroundWork, kept so the
 *  pickup and the parked watchdog can tell it from a plain idle (#2661); waiting→needs-input (a dialog
 *  owns input; Claude's internal `waiting` ≠ omnigent's — the collision both codebases
 *  warn about, kept OUT of the activity enum). */
export function readClaudeSelfReportEvidence(input: {
  sessionsDir: string;
  sessionName: string;
  seatNodeId: string;
  /** The seat's verified native Claude PID. Its own `<pid>.json` is the seat's, whatever its `name` (the conversation
   *  title, which `/rename` changes) says, while a process holds that PID; verifiedSelfReportPid names the limit. */
  pid?: number;
  /** That process's start time, from the same verified verdict. With it, the PID's file counts as this process's only when
   *  it was written at or after that start (as readClaudePidSessionId binds it), so a surviving file from an earlier process
   *  that held the PID isn't read as this one's. */
  pidStartedAt?: string;
  read?: ClaudeSelfReportRead;
}): import("../domain/activity-taxonomy.js").ActivityEvidence | null {
  const read = input.read ?? defaultSelfReportRead;
  try {
    // `bound`: read from the current process's own file, written at or after that process started. Only a bound report's
    // `waiting` says a dialog owns input now; a name match (or a PID file older than its process) can be a leftover.
    let best: { status: string; statusUpdatedAt: number; file: string; bound: boolean } | null = null;
    if (input.pid !== undefined && (read.isAlive ?? defaultSelfReportRead.isAlive!)(input.pid)) {
      try {
        const file = nodePath.join(input.sessionsDir, `${input.pid}.json`);
        // The bytes and their write time from one descriptor when the reader offers it (the default does).
        const together = read.readWithStat ? read.readWithStat(file) : null;
        const record = JSON.parse(together ? together.text : read.readFile(file)) as
          { pid?: unknown; status?: unknown; statusUpdatedAt?: unknown };
        if (record.pid === input.pid && typeof record.status === "string" && typeof record.statusUpdatedAt === "number") {
          const started = input.pidStartedAt ? Date.parse(input.pidStartedAt) : Number.NaN;
          let written = together ? together.mtimeMs : Number.NaN;
          if (!together) { try { written = (read.mtimeMs ?? defaultSelfReportRead.mtimeMs!)(file); } catch { /* unread: not bound */ } }
          // As readClaudePidSessionId binds it: written at or after the process's start, with no allowance. The send gate
          // also re-reads the process table around its read (startup.ts), so a reused PID's leftover file can't hold a send.
          const bound = Number.isFinite(started) && Number.isFinite(written) && written >= started;
          best = { status: record.status, statusUpdatedAt: record.statusUpdatedAt, file: `${input.pid}.json`, bound };
        }
      } catch { /* no file for this process: the name match below, as before */ }
    }
    for (const file of best ? [] : read.listFiles(input.sessionsDir)) {
      if (!file.endsWith(".json")) continue;
      let record: { name?: unknown; status?: unknown; statusUpdatedAt?: unknown };
      try {
        record = JSON.parse(read.readFile(nodePath.join(input.sessionsDir, file))) as typeof record;
      } catch {
        continue; // one malformed file never breaks the rung
      }
      if (record.name !== input.sessionName) continue;
      if (typeof record.status !== "string" || typeof record.statusUpdatedAt !== "number") continue;
      if (!best || record.statusUpdatedAt > best.statusUpdatedAt) {
        best = { status: record.status, statusUpdatedAt: record.statusUpdatedAt, file, bound: false };
      }
    }
    if (!best) return null;
    const base = {
      seatNodeId: input.seatNodeId,
      sessionName: input.sessionName,
      rung: "self-report" as const,
      sourceId: "claude:pid-json",
      seq: best.statusUpdatedAt, // self-dated monotonic, within one file
      observedAt: new Date(best.statusUpdatedAt).toISOString(),
      sourceFile: best.file,
    };
    switch (best.status) {
      case "busy":
        return { ...base, activity: "working" };
      case "idle":
        return { ...base, activity: "idle-at-prompt" };
      case "shell":
        return { ...base, activity: "idle-at-prompt", backgroundWork: true };
      case "waiting":
        // Only the current process's own report says a dialog owns input now; any other `waiting` reads as unknown.
        return best.bound ? { ...base, needsInput: { count: 1, reason: "dialog owns input" } } : null;
      default:
        return null; // unknown vocabulary — undocumented internal, never guess
    }
  } catch {
    return null; // unreadable dir ⇒ fall down the ladder
  }
}
