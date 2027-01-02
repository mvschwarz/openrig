import { sentClaudeDenyInsteadOfPrompting } from "./claude-settings-transport.js";
import { composedSeatPermissionPolicy, continuationChoiceNotes, CONTINUATION_RULES_NOT_APPLIED, resolveContinuationModel, resumedClaudeArguments, sendsSeatPermissionPolicy, sentClaudeAutoMode, sentClaudeDeniedMcpServers, appliedClaudeDeniedMcpServers, capturedClaudeDeniedMcpServers, handwrittenClaudeDeniedMcpServers, type ClaudeContinuationLaunch } from "../domain/claude-continuation-launch.js";
import type { ClaudePermissionRules } from "../domain/claude-permission-rules.js";
import { claudeAutoModeForLaunch, type ClaudeAutoModeChoice } from "../domain/claude-auto-mode.js";
import { claudeDeniedMcpServersForLaunch, keptClaudeDeniedMcpServersWarning, type ClaudeDeniedMcpServersChoice } from "../domain/claude-denied-mcp-servers.js";
import { compactionPacketLaunchEnv, managedRestoreReadRules, restoreSessionUserHome, withManagedRestoreReads, type RestoreReadPolicy } from "../domain/managed-restore-read-access.js";
import { decisionsReaderRules, operationalLaunchArgs, teamRosterEditRules, replacedTeamRosterEditRules, withAllowRules } from "./kernel-authority.js";
import { transportClaudeSettings, withClaudeSeatFolder } from "./claude-settings-transport.js";
import type { ClaudeLaunchTelemetry } from "./claude-launch-telemetry.js";
import { claudeMcpArgs, claudeMcpLaunchEnv, type ClaudeMcp } from "../domain/claude-mcp.js";
import { claudeRoleMcpLaunchError, legacyClaudeMcpOptOutWarning, reconcileClaudeRoleMcp, type RoleMcpReader } from "../domain/role-mcp.js";
import { claudeSeatTokenFallbackNotice, claudeSeatTokenUnknownNotice, isClaudeSeatTokenFallback } from "../domain/claude-seat-token.js";
import { setTimeout as sleep } from "node:timers/promises";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import { shellQuote } from "./shell-quote.js";
import { claudeResumeLaunchEnv, claudeResumeLaunchPrefix, commandEnvPrefix } from "./claude-resume-launch.js";
import { claudePostureFlag, claudeClassicRendererEnvPrefix } from "./yolo-mode.js";
import { assessNativeResumeProbe, CLAUDE_PROCESS_ONLY_RESUME, claudeForkRejection, claudeResumeSignInEvidence, claudeResumeSignInMessage, hasClaudeDrawnInput, noConversationFoundOwner, outputAfterStagedLaunch } from "../domain/native-resume-probe.js";
import { latchingConsoleReader, observeClaudePaneRuntime, observeClaudeResumeLaunch, verifyClaudePaneProcess, verifyPaneIdleShell, type ClaudeLaunchedProcess, type NativeProcessLister } from "../domain/native-process-lineage.js";
import { observeClaudePermission, type AppliedLaunchObservation } from "../domain/permission-drift.js";
import { automaticPermissionFallbackWarning, unresolvedClaudePermissionModes, type AutomaticPermissionFallback } from "../domain/native-permission-selection.js";
import type { ClaudeManagedLaunch } from "../domain/claude-managed-launch.js";
import { seatLaunchAdditionArgs, seatLaunchAdditionShellArgs, type SeatLaunchAdditions } from "../domain/seat-launch-additions.js";
import type { PrepareCodexSeatFolder } from "../domain/codex-team-workspace.js";

export type ResumeResult = { claudeReopenReady?: true; claudeReopenRejected?: true } & (
  // `launchedProcess` (Claude): the process this resume's own identity check observed (#1077).
  | { ok: true; appliedLaunch?: AppliedLaunchObservation; launchedProcess?: ClaudeLaunchedProcess;
    /** Launch notes for the person, such as a seat token that wasn't applied. */
    warnings?: string[] }
  // Non-terminal: a chooser or an inconclusive observation must preserve the
  // launch. Attention is not proof of native identity or successful continuity.
  | { ok: false; code: "attention_required"; message: string; evidence?: string;
    appliedLaunch?: AppliedLaunchObservation;
    /** The launch was kept without proof and without a gate (Claude may still be starting): unverified, not lost. */
    resumeUnproven?: true;
    /** The launch notes of the launch it retained, as a resumed result carries them (such as rules not applied). */
    warnings?: string[] }
  | { ok: false; code: string; message: string;
    /** The launch's own notes, kept when it didn't resume (such as a seat held at a startup gate). */
    warnings?: string[] });

const CLAUDE_TYPES = new Set(["claude_name", "claude_id"]);

/** The legacy name and native ID are both supported Claude resume inputs. */
export function isClaudeResumeType(resumeType: string | null | undefined): boolean {
  return resumeType != null && CLAUDE_TYPES.has(resumeType);
}

interface ClaudeResumeOptions {
  roleMcp?: RoleMcpReader;
  openrigHome?: string;
  /** The compaction settings the restore reads from, so the launch grants those files too. */
  restoreReadPolicy?: () => RestoreReadPolicy | null;
  /** #3245: what a seat reads by path when its restore has launch.claude_sideload off, granted with the restore reads. */
  sideloadOffReads?: (nodeId: string) => { files: string[]; trees: string[] };
  prepareSeatFolder?: PrepareCodexSeatFolder;
  /** Slice 13: whether this restore adds a seat's hook bridge (opted in, on a Claude with asyncRewake). */
  hookBridgeLaunch?: (nodeId: string, executable?: string) => boolean | Promise<boolean>;
  /** #3871: the seat's Remote Control choice, read at each restore as on a fresh launch; null when unset. */
  remoteControlLaunch?: (nodeId: string) => boolean | null;
  launchTelemetry?: ClaudeLaunchTelemetry;
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  claudeManagedLaunch?: ClaudeManagedLaunch;
  listProcesses?: NativeProcessLister;
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class ClaudeResumeAdapter {
  constructor(
    private tmux: TmuxAdapter,
    private options: ClaudeResumeOptions = {}
  ) {}

  canResume(resumeType: string | null, resumeToken: string | null): boolean {
    if (!isClaudeResumeType(resumeType)) return false;
    if (!resumeToken) return false;
    return true;
  }

  async resume(
    tmuxSessionName: string,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    // OPR.0.4.8.3 Seam B: the seat's PERSISTED resolved posture (restore re-derivation);
    // absent = the env decision (0.4.8.2), unchanged.
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    // 0.5.2-07: the seat's SPEC-pinned model. TRAILING param so existing positional callers that pass
    // resolvedPosture as the 5th arg stay correct; threaded so the legacy (non-pod-aware) restore boots
    // the resumed seat on its spec model, not the runtime default; absent → command byte-identical.
    model?: string | null,
    selectedPermissionMode?: string,
    nodeId?: string,
    effort?: string | null,
    nonInterruptive?: boolean,
    kernelAuthority?: boolean,
    teamPermissionDefault?: boolean,
    advisor?: string | null,
    // OPR.0.7.0.9: the seat's own launch additions (copies in its seat storage); absent → byte-identical.
    launchAdditions?: SeatLaunchAdditions,
    claudePermissions?: ClaudePermissionRules,
    beforeNativeDispatch?: () => boolean,
    executable?: string,
    claudeMcp?: ClaudeMcp,
    launchWrapper?: readonly string[],
    continuation?: ClaudeContinuationLaunch,
    claudeAutoMode?: ClaudeAutoModeChoice,
    /** The reserved occupant for this restore; the kept tmux pane may still carry its predecessor's value. */
    occupantGeneration?: string,
    observeClaudeReopen?: boolean,
    script?: string,
    /** A seat on Claude's own mode: no permission flag, as on its fresh launch. */
    claudeNativeDefault?: boolean,
    automaticPermissionFallback?: AutomaticPermissionFallback,
    /** #3245: launch.claude_sideload as the restore read it; off, the seat's skill list and skills are readable. */
    claudeSideload = true,
    claudeDeniedMcpServers?: ClaudeDeniedMcpServersChoice,
  ): Promise<ResumeResult> {
    if (!this.canResume(resumeType, resumeToken)) {
      return { ok: false, code: "no_resume", message: "Claude resume not available" };
    }

    // OPR.0.4.8.2: the RESTORE path uses the SAME launch-posture decision as fresh launch (the
    // unconditional acceptEdits floor when OFF; the full bypass when YOLO is ON) — every seat.
    // 0.5.2-07: --model matches the fresh-launch adapter (claude-code-adapter), emitted after posture.
    const modelArg = model ? ` --model ${shellQuote(model)}` : "";
    const effortArg = effort ? ` --effort ${shellQuote(effort)}` : "";
    advisor = advisor?.trim();
    const advisorArg = advisor ? ` --advisor ${shellQuote(advisor)}` : "";
    const roleMcp = this.options.roleMcp?.(nodeId, "claude-code") ?? { args: [], warnings: [] };
    const mcpError = !claudeMcp && claudeRoleMcpLaunchError(roleMcp.args);
    if (mcpError) return { ok: false, code: "mcp_configuration_too_large", message: mcpError };
    const mcpArgs = [...claudeMcpArgs(claudeMcp), ...(claudeMcp ? [] : roleMcp.args)];
    const mcpArg = mcpArgs.map(arg => ` ${shellQuote(arg)}`).join("");
    const additionArgs = seatLaunchAdditionArgs(launchAdditions);
    const additionArg = seatLaunchAdditionShellArgs(launchAdditions, shellQuote); // each flag bare, each value quoted
    const defaultWarnings: string[] = claudeMcp ? [] : [...roleMcp.warnings];
    if (claudeMcp && roleMcp.args.length) defaultWarnings.push("Role MCP servers were not loaded because this seat explicitly selects claude_mcp: none.");
    let managed: Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>> | undefined;
    if (selectedPermissionMode !== undefined) {
      try {
        if (!nodeId || !this.options.claudeManagedLaunch) await unresolvedClaudePermissionModes();
        managed = await this.options.claudeManagedLaunch!.prepare({ nodeId: nodeId!, cwd, session: tmuxSessionName,
          ...(executable ? { executable } : {}), ...(script ? { script } : {}), ...(launchWrapper?.length ? { launchWrapper } : {}),
          ...(occupantGeneration ? { generation: occupantGeneration } : {}), recordToken: true, ...(claudeSideload ? {} : { claudeSideload }),
          ...(continuation?.configDir !== undefined ? { continuationConfigDir: continuation.configDir } : {}) }, selectedPermissionMode);
      } catch (error) {
        const warning = automaticPermissionFallbackWarning(error, selectedPermissionMode, automaticPermissionFallback);
        if (!warning) return { ok: false, code: "permission_selection_refused", message: (error as Error).message };
        selectedPermissionMode = undefined;
        kernelAuthority = automaticPermissionFallback!.kernelAuthority;
        teamPermissionDefault = automaticPermissionFallback!.teamPermissionDefault;
        defaultWarnings.push(warning);
      }
    }
    // A seat's own subscription token, as on a fresh launch (claude-code-adapter.ts).
    let seatToken: ReturnType<ClaudeManagedLaunch["seatTokenLaunch"]> = null;
    if (!managed && nodeId) {
      try { seatToken = this.options.claudeManagedLaunch?.seatTokenLaunch?.(nodeId, { recordFor: tmuxSessionName }) ?? null; }
      catch (error) { return { ok: false, code: "api_key_unavailable", message: (error as Error).message }; }
    }
    const requiresApiKey = seatToken?.ref.kind === "api-key";
    const tokenWarnings: string[] = [...defaultWarnings, ...(managed?.warnings ?? seatToken?.warnings ?? [])];
    if (seatToken) tokenWarnings.push(...(await this.options.claudeManagedLaunch?.tokenPrecedenceWarnings?.(nodeId!, seatToken.ref) ?? []));
    const choice = { claudePermissions, claudeAutoMode, claudeDeniedMcpServers, kernelAuthority, teamPermissionDefault, nonInterruptive, launchPosture: resolvedPosture, permissionMode: selectedPermissionMode,
      // The version gate reads the Claude this resume runs, not PATH's: the managed launch's selection (which reuses the
      // seat's start path when the caller names none), and a Node-run script rather than its Node.
      hookBridge: nodeId ? (await this.options.hookBridgeLaunch?.(nodeId,
        (managed ? managed.selectedScript ?? managed.executable : script ?? executable) ?? undefined)) === true : false,
      remoteControl: nodeId ? this.options.remoteControlLaunch?.(nodeId) ?? null : null };
    const posture = claudePostureFlag(process.env, resolvedPosture, selectedPermissionMode, claudeNativeDefault);
    const autoMode = claudeAutoModeForLaunch(claudeAutoMode);
    if (autoMode.warning) tokenWarnings.push(autoMode.warning);
    const deniedMcpServers = claudeDeniedMcpServersForLaunch(claudeDeniedMcpServers);
    if (deniedMcpServers.warning) tokenWarnings.push(deniedMcpServers.warning);
    const restorePolicy = this.options.restoreReadPolicy?.() ?? {};
    const userHome = /^~[\\/]/.test(restorePolicy.extraInstructionFile?.trim() ?? "") ? await restoreSessionUserHome(this.tmux, tmuxSessionName) : undefined;
    const settingsSeat = { openrigHome: this.options.openrigHome, session: tmuxSessionName };
    const restoreContext = {
      openrigHome: this.options.openrigHome, session: tmuxSessionName, cwd, nativeSessionId: resumeToken!,
      ...restorePolicy, userHome,
      ...(nodeId && !claudeSideload && this.options.sideloadOffReads ? { skillReads: this.options.sideloadOffReads(nodeId) } : {}),
    };
    // On the team default, the team's roster file too (teamRosterEditRules), as a fresh launch has it.
    const rosterRules = teamRosterEditRules(choice, restorePolicy.workspaceRoot);
    const seatFolder = this.options.prepareSeatFolder ? () => this.options.prepareSeatFolder!(tmuxSessionName, true) : undefined;
    let launchArgs = withAllowRules(withManagedRestoreReads(operationalLaunchArgs("claude-code", choice), restoreContext), rosterRules);
    let wrapperPrefix = "";
    if (!managed && executable && launchWrapper?.length) {
      if (!this.options.seatLaunchEnvironment) return { ok: false, code: "resume_failed", message: "launch_wrapper support unavailable; no agent started." };
      try { wrapperPrefix = this.options.seatLaunchEnvironment.resolveLaunchWrapper(launchWrapper).map(shellQuote).join(" ") + " "; }
      catch { return { ok: false, code: "resume_failed", message: "launch_wrapper unavailable; no agent started." }; }
    }
    // A seat that records Claude rules sends its composed rule lists and permission hook, not the running process's.
    const replacedRosterRules = replacedTeamRosterEditRules(restorePolicy.workspaceRoot);
    const seatPolicy = claudePermissions !== undefined ? composedSeatPermissionPolicy(launchArgs) : undefined;
    // The model captured arguments carry, and which evidence decided it: this launch's own kept model, the running
    // --model, else the seat's saved one (`model`), else none.
    const modelChoice = continuation?.args ? resolveContinuationModel({ captured: continuation.args, keep: continuation.keepModel, saved: model }) : undefined;
    let nativeArgs = resumedClaudeArguments(continuation, ["--permission-mode", selectedPermissionMode!, ...launchArgs, ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), ...(advisor ? ["--advisor", advisor] : []), ...mcpArgs, ...additionArgs, "--resume", resumeToken!], resumeToken!, effort, posture, autoMode.block ?? null, settingsSeat, seatPolicy,
      continuation?.args ? [...managedRestoreReadRules(restoreContext), ...rosterRules, ...decisionsReaderRules(choice)] : [],
      replacedRosterRules, modelChoice, deniedMcpServers.names ?? null);
    if (continuation?.args) {
      const warning = legacyClaudeMcpOptOutWarning(continuation.args, claudeMcp, continuation.openrigMcpOptOut);
      if (warning) tokenWarnings.push(warning);
      nativeArgs = reconcileClaudeRoleMcp(nativeArgs, roleMcp.args, claudeMcp, continuation.openrigMcpOptOut);
    }
    const sentNative = !!managed || !!(continuation?.args && executable);
    // The captured arguments were what this resume sent; otherwise it sent its ordinary ones, which carry the seat's own
    // choices, so the continuation's notes don't apply.
    const sentContinuation = sentNative && !!continuation?.args;
    if (seatPolicy && sentContinuation && !sendsSeatPermissionPolicy(nativeArgs, seatPolicy, settingsSeat)) tokenWarnings.push(CONTINUATION_RULES_NOT_APPLIED);
    if (sentContinuation) {
      tokenWarnings.push(...continuationChoiceNotes(continuation, posture, modelChoice, { rules: replacedRosterRules, sentArgs: nativeArgs, seat: settingsSeat }));
    }
    const packetEnv = { ...compactionPacketLaunchEnv(),
      ...claudeMcpLaunchEnv(claudeMcp, continuation?.openrigMcpOptOut) };
    // The survey default (CLAUDE_FEEDBACK_SURVEY_ENV) for the classic commands below; a managed command decides it itself.
    const surveyEnv = nodeId && !managed ? await this.options.claudeManagedLaunch?.feedbackSurveyDefault?.(nodeId, tmuxSessionName) ?? {} : {};
    let statusLineDecision: import("../domain/types.js").StatusLineDecision | null = null;
    let deniedNotApplied: import("../domain/claude-denied-mcp-servers.js").ClaudeDeniedMcpNotApplied | undefined;
    // Only captured arguments hold a list that can stand in for a saved one that doesn't fit.
    const capturedDenied = sentNative && continuation?.args ? capturedClaudeDeniedMcpServers(continuation, settingsSeat) : null;
    let claudeNotesFolder: string | null = null;
    const transportSettings = async (args: string[]) => {
      const denied = deniedMcpServers.names ? { saved: deniedMcpServers.names, previous: capturedDenied,
        onNotApplied: (result: import("../domain/claude-denied-mcp-servers.js").ClaudeDeniedMcpNotApplied) => { deniedNotApplied = result; } } : undefined;
      if (!nodeId || !this.options.launchTelemetry) args = withClaudeSeatFolder(args, seatFolder, settingsSeat, cwd, tokenWarnings, {
        configDir: managed?.configDir ?? continuation?.configDir ?? undefined, denied, onSeatFolderAdded: folder => { claudeNotesFolder = folder; },
      });
      return transportClaudeSettings(nodeId ? await this.options.launchTelemetry?.({
        args, nodeId, cwd, session: tmuxSessionName, paneSession: tmuxSessionName, seatFolder,
        onSeatFolderAdded: folder => { claudeNotesFolder = folder; }, onStatusLineDecision: decision => { statusLineDecision = decision; },
        configDir: managed?.configDir ?? continuation?.configDir ?? undefined,
        executable: managed?.executable ?? executable, warnings: tokenWarnings, ...(claudeSideload === false ? { claudeSideload: false } : {}),
        ...(denied ? { denied } : {}),
      }) ?? args : args, settingsSeat, tokenWarnings, continuation?.args);
    };
    if (sentNative) nativeArgs = await transportSettings(nativeArgs);
    else launchArgs = await transportSettings(launchArgs);
    const permissionMode = posture + launchArgs.map(arg => ` ${shellQuote(arg)}`).join("");
    const cmd = managed ? managed.command(nativeArgs, { ...claudeResumeLaunchEnv(resumeToken!), ...packetEnv })
      : `${claudeResumeLaunchPrefix(resumeToken!)}${commandEnvPrefix({ ...surveyEnv, ...packetEnv })}${claudeClassicRendererEnvPrefix(process.env)}${executable ? `exec ${wrapperPrefix}${shellQuote(executable)}${script ? ` ${shellQuote(script)}` : ""}` : "claude"} ${permissionMode}${modelArg}${effortArg}${advisorArg}${mcpArg}${additionArg} --resume ${shellQuote(resumeToken!)}`;

    const configPrefix = continuation?.configDir != null && this.options.seatLaunchEnvironment ? `CLAUDE_CONFIG_DIR=${shellQuote(continuation.configDir)} ` : "";
    const generationPrefix = occupantGeneration ? `OPENRIG_OCCUPANT_GENERATION=${shellQuote(occupantGeneration)} ` : "";
    const classicCommand = generationPrefix + configPrefix + (continuation?.args && executable
      ? `${claudeResumeLaunchPrefix(resumeToken!)}${commandEnvPrefix({ ...surveyEnv, ...packetEnv })}exec ${wrapperPrefix}${shellQuote(executable)}${script ? ` ${shellQuote(script)}` : ""} ${nativeArgs.map(shellQuote).join(" ")}` : cmd);
    if (!managed && continuation?.configDir !== undefined && !configPrefix) tokenWarnings.push("This classic launch cannot privately apply the captured config selector; ordinary pane selection is used.");
    // Recorded from the arguments actually sent: captured continuation arguments carry the running process's settings.
    const sentAutoMode = managed || (continuation?.args && executable) ? sentClaudeAutoMode(nativeArgs, settingsSeat) : autoMode.block ?? null;
    if (sentAutoMode === undefined) tokenWarnings.push("The running Claude's --settings is a file, so this relaunch can't set or check its auto mode block; status shows the block as unknown.");
    // Captured arguments sent again can hold a key OpenRig didn't send, which is recorded as such.
    // A handwritten list that was sent stays on record when its settings are too large to read back.
    const sentDenied = deniedNotApplied && capturedDenied?.handwritten ? handwrittenClaudeDeniedMcpServers(capturedDenied.value)
      : continuation?.args && sentNative ? appliedClaudeDeniedMcpServers(nativeArgs, settingsSeat, deniedNotApplied ? continuation.appliedDeniedMcpServers : deniedMcpServers.names)
      : managed || (continuation?.args && executable) ? sentClaudeDeniedMcpServers(nativeArgs, settingsSeat) : deniedNotApplied ? null : deniedMcpServers.names ?? null;
    if (sentDenied && "handwritten" in sentDenied && !deniedNotApplied) tokenWarnings.push(keptClaudeDeniedMcpServersWarning(tmuxSessionName, !!deniedMcpServers.warning));
    if (sentDenied === undefined) tokenWarnings.push("The running Claude's --settings is a file, so this relaunch can't set or check its denied MCP server list; status shows the list as unknown.");
    const appliedLaunch = { ...observeClaudePermission(posture), ...(claudeNotesFolder ? { claudeNotesFolder } : {}), ...(statusLineDecision ? { statusLineDecision } : {}),
      claudeAutoMode: sentAutoMode === undefined ? { unknown: "settings_file" as const } : sentAutoMode,
      claudeDenyInsteadOfPrompting: sentClaudeDenyInsteadOfPrompting(managed || (continuation?.args && executable) ? nativeArgs : launchArgs, settingsSeat),
      claudeDeniedMcpServers: sentDenied === undefined ? { unknown: "settings_file" as const } : sentDenied,
      ...(deniedNotApplied ? { claudeDeniedMcpNotApplied: deniedNotApplied } : {}) };

    const assertSelected = beforeNativeDispatch ? () => { if (!beforeNativeDispatch()) throw new Error("Selected history changed before Claude resume input"); } : undefined;
    const beforeManagedInput = beforeNativeDispatch ? () => { assertSelected?.(); managed?.assertCurrent?.(); } : managed?.assertCurrent;

    const sendClassic = async () => {
      if (!this.options.seatLaunchEnvironment) {
        if (launchWrapper?.length) return { ok: false as const, code: "resume_failed", message: "launch_wrapper support unavailable; no agent started." };
        if (requiresApiKey) return { ok: false as const, code: "api_key_unavailable", message: "This launch cannot apply the selected API key; no Claude process started." };
        if (seatToken) tokenWarnings.push(this.options.claudeManagedLaunch?.tokenNotApplied?.(nodeId!, seatToken.ref, "this launch path can't run the token step") ?? claudeSeatTokenFallbackNotice(seatToken.ref, "this launch path can't run the token step"));
        if (beforeNativeDispatch && !beforeNativeDispatch()) return { ok: false as const, code: "selection_changed", message: "Selected history changed before Claude resume input" };
        return assertSelected ? this.tmux.sendText(tmuxSessionName, classicCommand, assertSelected) : this.tmux.sendText(tmuxSessionName, classicCommand);
      }
      const omitted: { reason?: string } = {};
      const staged = await this.options.seatLaunchEnvironment.command(tmuxSessionName, classicCommand, { runtime: "claude-code", nodeId,
        ...(occupantGeneration ? { generation: occupantGeneration } : {}),
        ...(launchWrapper?.length ? { launchWrapper } : {}), ...(executable && launchWrapper?.length ? { claudeShellLookup: false as const } : {}),
        ...(seatToken ? { claudeTokenStep: seatToken.step, onClaudeTokenOmitted: (reason: string) => { omitted.reason = reason; } } : {}) });
      if (seatToken && !staged.includes(seatToken.step)) {
        if (requiresApiKey) return { ok: false as const, code: "api_key_unavailable", message: "This pane cannot apply the selected API key; no Claude process started." };
        const why = omitted.reason ?? "the seat's pane shell can't run the token step";
        tokenWarnings.push(this.options.claudeManagedLaunch?.tokenNotApplied?.(nodeId!, seatToken.ref, why) ?? claudeSeatTokenFallbackNotice(seatToken.ref, why));
      }
      if (beforeNativeDispatch && !beforeNativeDispatch()) return { ok: false as const, code: "selection_changed", message: "Selected history changed before Claude resume input" };
      // The token step is POSIX shell: a fish pane runs the launch with /bin/sh rather than sourcing it.
      const shellOptions = { sourceInPane: true, ...(seatToken && staged.includes(seatToken.step) ? { posix: true } : {}) };
      return assertSelected ? this.tmux.sendShellCommand(tmuxSessionName, staged, assertSelected, shellOptions)
        : this.tmux.sendShellCommand(tmuxSessionName, staged, undefined, shellOptions);
    };
    if (beforeNativeDispatch && !beforeNativeDispatch()) return { ok: false, code: "attention_required", message: "Selected history changed during Claude resume preparation; no native command was sent." };
    if (occupantGeneration) {
      try { await this.tmux.setSessionEnv(tmuxSessionName, "OPENRIG_OCCUPANT_GENERATION", occupantGeneration); }
      catch { tokenWarnings.push("The tmux session environment could not be updated; the resumed process still receives the current occupant generation."); }
    }
    const textResult = managed ? await this.tmux.sendShellCommand(tmuxSessionName, cmd, beforeManagedInput) : await sendClassic();
    if (!textResult.ok) {
      // sendText failed — nothing in the buffer, no cleanup needed
      return { ok: false, code: "resume_failed", message: textResult.message };
    }

    const keyResult = managed || this.options.seatLaunchEnvironment ? { ok: true as const }
      : await (assertSelected ? this.tmux.sendKeys(tmuxSessionName, ["Enter"], assertSelected) : this.tmux.sendKeys(tmuxSessionName, ["Enter"]));
    if (!keyResult.ok) {
      // Partial failure: command text is in the buffer but Enter failed.
      // Best-effort cleanup: send C-c to clear the typed command.
      if (!beforeNativeDispatch || beforeNativeDispatch()) await this.tmux.sendKeys(tmuxSessionName, ["C-c"], assertSelected);
      return { ok: false, code: "resume_failed", message: keyResult.message };
    }

    // A launch sent through sendShellCommand (managed, or classic with the seat's launch environment) went as a staged
    // script, run by the line it typed; that line marks this launch in the pane. One typed inline has none.
    const launchLine = managed || this.options.seatLaunchEnvironment ? this.tmux.stagedLaunchTypedLine?.(tmuxSessionName) : undefined;
    const fork = observeClaudeReopen
      ? { typedLine: managed || this.options.seatLaunchEnvironment ? launchLine : classicCommand } : undefined;
    const result = await this.verifyResume(tmuxSessionName, resumeToken!, process.platform === "win32"
      ? managed ?? (executable ? { executable, selectedScript: script } : undefined) : undefined, launchLine, fork).catch((error): ResumeResult => ({
      ok: false,
      code: "attention_required",
      message: `Claude resume observation unavailable; launch retained: ${error instanceof Error ? error.message : String(error)}`,
    }));
    // The command was sent and Claude resumed, or its launch is retained at a screen that needs attention: what the token step
    // did, not what the earlier check expected, is what's reported (unknown when no usable record says, such as a step that
    // hasn't run yet). A launch that already says the step couldn't run reports that alone.
    const launchedToken = managed?.seatToken ?? seatToken;
    const retained = !result.ok && result.code === "attention_required";
    if ((result.ok || retained) && launchedToken && launchedToken.ref.kind !== "api-key" && !tokenWarnings.some(isClaudeSeatTokenFallback)) {
      tokenWarnings.push(...(this.options.claudeManagedLaunch?.tokenLaunchWarnings?.(nodeId!, launchedToken)
        ?? [claudeSeatTokenUnknownNotice(launchedToken.ref, "this launch can't read its token step's record")]));
    }
    const warnings = result.ok ? [...tokenWarnings, ...(result.warnings ?? [])] : [];
    if (result.ok) return { ...result, appliedLaunch, ...(warnings.length ? { warnings } : {}) };
    // The launch is retained while it needs attention, so its notes still describe the process that runs.
    if (result.code !== "attention_required") return result;
    return { ...(result as Extract<ResumeResult, { code: "attention_required" }>), appliedLaunch,
      ...(tokenWarnings.length ? { warnings: [...tokenWarnings] } : {}) };
  }

  private async verifyResume(tmuxSessionName: string, resumeToken: string, selected?: { executable: string; selectedScript?: string }, launchLine?: string,
    fork?: { typedLine?: string }): Promise<ResumeResult> {
    const pollMs = this.options.pollMs ?? 200;
    const maxWaitMs = this.options.maxWaitMs ?? 5_000;
    const sleepFn = this.options.sleep ?? sleep;
    const attempts = Math.max(1, Math.floor(maxWaitMs / Math.max(pollMs, 1)) + 1);
    // Only a "No conversation found" below this launch's typed line is this launch's (noConversationFoundOwner). An earlier
    // launch's is set aside, and the screen this launch has drawn below that line is judged instead. One that can't be
    // placed (any, while the launch is unread; one whose typed line isn't in view) keeps polling.
    const notFoundOwner = (content: string) => noConversationFoundOwner(content,
      { typedLine: launchLine, unread: this.tmux.stagedLaunchUnread?.(tmuxSessionName) === true });

    const unread = () => this.tmux.stagedLaunchUnread?.(tmuxSessionName) === true;
    const rejection = (content: string) => fork && claudeForkRejection(content, fork.typedLine, unread(), resumeToken)
      ? { claudeReopenRejected: true as const } : {};
    const readyFrame = (content: string) => {
      if (!fork?.typedLine?.trim() || unread()) return false;
      const screen = outputAfterStagedLaunch(content, fork.typedLine);
      return screen !== null && hasClaudeDrawnInput(screen);
    };
    // Every console read of this resume: after one slow failure it asks no more.
    const latched = latchingConsoleReader();
    let consoleFailures = 0;
    const consoleProcesses: typeof latched = async (pid) => {
      const members = await latched(pid);
      if (members === null) consoleFailures++;
      return members;
    };
    const observedReady = async (content: string): Promise<ResumeResult> => {
      if (!readyFrame(content)) return { ok: true };
      const process = await observeClaudeResumeLaunch({ target: tmuxSessionName, tmux: this.tmux,
        listProcesses: this.options.listProcesses, consoleProcesses, token: resumeToken });
      return process ? { ok: true, launchedProcess: process, claudeReopenReady: true } : { ok: true };
    };

    for (let attempt = 0; attempt < attempts; attempt++) {
      const paneCommand = await this.tmux.getPaneCommand(tmuxSessionName);
      const paneContent = (await this.tmux.capturePaneContent(tmuxSessionName, 40)) ?? "";
      let probe = assessNativeResumeProbe({
        runtime: "claude-code",
        paneCommand,
        paneContent,
      });

      if (probe.code === "no_conversation_found") {
        const report = notFoundOwner(paneContent);
        if (report.owner === "this") {
          return {
            ok: false,
            code: "retry_fresh",
            message: "Claude resume failed: no conversation found for the requested session",
            ...rejection(paneContent),
          };
        }
        if (report.owner === "earlier" && report.since !== undefined) {
          probe = assessNativeResumeProbe({ runtime: "claude-code", paneCommand, paneContent: report.since });
        }
      }

      // L3: Claude resume-selection prompt → attention_required (not failed).
      // The runtime is alive and recoverable but blocked on operator selection.
      // Decision 2 forbids auto-answering; surface evidence and let the
      // operator/UI act, then later reconciliation may upgrade to
      // operator_recovered when the pane reaches usable state.
      if (probe.status === "attention_required") {
        return {
          ok: false,
          code: "attention_required",
          message: probe.detail,
          evidence: paneContent.split("\n").slice(-12).join("\n"),
        };
      }

      // A foreground Claude alone is a running process, not a resumed conversation: keep polling for its screen (a dialog
      // Claude opens first, such as its trust dialog in a moved folder, is drawn after the process starts) or its
      // "No conversation found", and accept it at the final read below, with its warning, if that's still all there is.
      if (probe.status === "resumed" && !probe.foregroundOnly) {
        return observedReady(paneContent);
      }

      if (attempt < attempts - 1) {
        await sleepFn(pollMs);
      }
    }

    const finalCommand = await this.tmux.getPaneCommand(tmuxSessionName);
    const finalContent = (await this.tmux.capturePaneContent(tmuxSessionName, 40)) ?? "";
    let finalProbe = assessNativeResumeProbe({
      runtime: "claude-code",
      paneCommand: finalCommand,
      paneContent: finalContent,
    });
    let finalScreen = finalContent;

    if (finalProbe.code === "no_conversation_found") {
      const report = notFoundOwner(finalContent);
      if (report.owner === "this") {
        return { ok: false, code: "retry_fresh", message: "Claude resume failed: no conversation found for the requested session", ...rejection(finalContent) };
      }
      if (report.owner === "earlier" && report.since !== undefined) {
        finalScreen = report.since;
        finalProbe = assessNativeResumeProbe({ runtime: "claude-code", paneCommand: finalCommand, paneContent: finalScreen });
      } else {
        return {
          ok: false,
          code: "attention_required",
          message: `Claude resume could not be verified; launch retained: the "No conversation found" on screen may be from an earlier launch (${report.owner === "earlier"
            ? "the pane's shell hasn't read this launch yet" : "this launch's typed line, which would tell, isn't in view"}), so Claude may still be starting.`,
          evidence: finalContent.split("\n").slice(-12).join("\n"),
        };
      }
    }
    if (finalProbe.status === "attention_required") {
      return { ok: false, code: "attention_required", message: finalProbe.detail, evidence: finalContent.split("\n").slice(-12).join("\n") };
    }
    if (finalProbe.status === "resumed") {
      return finalProbe.foregroundOnly ? { ok: true, warnings: [CLAUDE_PROCESS_ONLY_RESUME] } : observedReady(finalContent);
    }

    // The exact --resume identity is stronger evidence than a pane command or
    // a version/footer heuristic. Use it with Claude's interactive prompt visible
    // (or behind a shell label, below), after the untrusted screen classifiers have had their say.
    const mayBeWrappedComposer = finalProbe.status === "inconclusive"
      || (finalProbe.status === "failed" && finalProbe.code === "returned_to_shell");
    const observation = { target: tmuxSessionName, tmux: this.tmux, listProcesses: this.options.listProcesses, consoleProcesses,
      expectedToken: resumeToken, selectedExecutable: selected?.executable, selectedScript: selected?.selectedScript };
    if (/(^|\n)\s*❯/.test(finalScreen) && mayBeWrappedComposer) {
      const identity = await verifyClaudePaneProcess(observation);
      if (identity) {
        const verifiedProbe = assessNativeResumeProbe({
          runtime: "claude-code",
          paneCommand: finalCommand,
          paneContent: finalScreen,
          claudeResumeIdentityVerified: true,
        });
        if (verifiedProbe.status === "resumed") {
          // The process this check proved is the launch's record of what it started; the caller
          // keeps it rather than reading the pane again.
          return { ok: true, ...(identity.process.startedAt
            ? { launchedProcess: { pid: identity.process.pid, startedAt: identity.process.startedAt },
              ...(readyFrame(finalContent) ? { claudeReopenReady: true as const } : {}) } : {}) };
        }
      }
    }

    if (finalProbe.code === "returned_to_shell") {
      // A shell label alone isn't a return to the shell: a launch script still starting Claude holds the pane the
      // same way. Only a proven, stable idle shell ends the resume; anything else keeps the launch for attention.
      // A shell that hasn't read the launch yet (a new pane's shell still running its startup files) is idle the same
      // way; the launch's own script, still there, tells them apart.
      const unread = this.tmux.stagedLaunchUnread?.(tmuxSessionName) === true;
      if (!unread && await verifyPaneIdleShell({ target: tmuxSessionName, tmux: this.tmux, consoleProcesses,
        ...(this.options.listProcesses ? { listProcesses: this.options.listProcesses } : {}) })) {
        return {
          ok: false,
          code: "retry_fresh",
          message: "Claude resume failed: pane returned to shell instead of entering Claude",
        };
      }
      // #2508: a launch subshell that didn't exec Claude (an rc alias or function, or a fallen-back environment
      // correction) keeps the shell as the label. A proven Claude naming this resume beneath it is the foreground
      // runtime, as a `claude` label is, before its prompt shows.
      const identity = await verifyClaudePaneProcess(observation);
      if (identity) {
        return { ok: true, ...(identity.process.startedAt
          ? { launchedProcess: { pid: identity.process.pid, startedAt: identity.process.startedAt } } : {}) };
      }
      return {
        ok: false,
        code: "attention_required",
        message: unread
          ? "Claude resume could not be verified; launch retained: the pane's shell hasn't read the launch yet (it may still be running its startup files), so Claude may still be starting."
          : "Claude resume could not be verified; launch retained: the pane shows a shell that isn't a proven idle shell, so a launch script may still be starting Claude.",
        evidence: finalContent.split("\n").slice(-12).join("\n"),
        resumeUnproven: true,
      };
    }

    // A conversation that resumed to Claude's login refusal as its latest reply reports it as the managed resume does, under
    // the managed path's gate evidence: the pane isn't provably back at an idle shell (a refusal above a shell is what Claude
    // left when it exited), and it holds no other conversation's Claude. Otherwise the launch is kept with the qualified
    // report. Either way the report names the refusal row, never the screen, whose refused turn may be startup text.
    if (finalProbe.code === "login_required") {
      const evidence = claudeResumeSignInEvidence(finalProbe);
      const lineage = { target: tmuxSessionName, tmux: this.tmux, consoleProcesses,
        ...(this.options.listProcesses ? { listProcesses: this.options.listProcesses } : {}) };
      const atIdleShell = this.tmux.stagedLaunchUnread?.(tmuxSessionName) !== true && await verifyPaneIdleShell(lineage);
      const failuresBefore = consoleFailures;
      // A console that couldn't be read leaves the pane's Claude unidentified, not another conversation's.
      // The launch's own Claude is checked by its selected executable and script; any other Claude in the pane is another's.
      const anotherConversation = !atIdleShell && !await verifyClaudePaneProcess({ ...lineage, expectedToken: resumeToken,
        selectedExecutable: selected?.executable, selectedScript: selected?.selectedScript })
        && consoleFailures === failuresBefore && await observeClaudePaneRuntime(lineage) !== null;
      return {
        ok: false,
        code: "attention_required",
        message: atIdleShell || anotherConversation ? `Claude resume could not be verified; launch retained: ${finalProbe.detail}`
          : claudeResumeSignInMessage(finalProbe),
        ...(evidence !== undefined ? { evidence } : {}),
      };
    }
    return {
      ok: false,
      code: "attention_required",
      message: `Claude resume could not be verified; launch retained: ${finalProbe.detail}`,
      evidence: finalContent.split("\n").slice(-12).join("\n"),
      // A known gate (workspace trust, a project MCP server's approval) waits on the person: attention, not an unproven resume.
      ...(finalProbe.code !== "trust_gate" && finalProbe.code !== "mcp_gate" ? { resumeUnproven: true as const } : {}),
    };
  }
}
