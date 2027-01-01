import { codexTeamWorkspaceRoots, type PrepareCodexSeatFolder, type PrepareCodexTeamWorkspace } from "../domain/codex-team-workspace.js";
import type { CodexGitAddDirResolver } from "../domain/codex-git-add-dirs.js";
import { operationalLaunchArg } from "./kernel-authority.js";
import { setTimeout as sleep } from "node:timers/promises";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import type { ResumeResult } from "./claude-resume.js";
import type { RoleMcpReader } from "../domain/role-mcp.js";
import { assessNativeResumeProbe, buildCodexResumeCore, codexNonLoginShellArg } from "../domain/native-resume-probe.js";
import { verifyCodexPaneProcess, verifyPaneIdleShell, type NativeProcessLister } from "../domain/native-process-lineage.js";
import { execRuntimeProbe } from "./runtime-probe-exec.js";
import { shellQuote } from "./shell-quote.js";
import { codexPostureArg } from "./yolo-mode.js";
import { observeCodexSandbox, type AppliedLaunchObservation } from "../domain/permission-drift.js";
import { codexMemberEnvelope, codexMemberLaunch, withSeatGitDirs, type CodexMemberPermissions } from "../domain/codex-member-permissions.js";
import { codexPolicyWarning, resolveCodexFilesystemHome, verifyCodexFilesystemPolicy, type CodexFilesystemVerifier } from "../domain/codex-filesystem-preflight.js";
import { unknownDaemonSupportMessage, type CodexDaemonSupportDetector } from "../domain/codex-daemon-support.js";
import { codexNetworkDefaultApplies, codexNetworkDefaultArg, readCodexGuidanceIfNeeded, type CodexNetworkDefaultReader } from "../domain/codex-network-default.js";
import type { CodexGuidanceObservation } from "../domain/codex-guidance-budget.js";
import { codexResumeEnvelopeArgs } from "../domain/codex-rebuild-permissions.js";
import { codexRetiredUntrusted, codexReviewerArg, codexUntrustedRetiredRefusal, type CodexLaunchApproval } from "../domain/codex-approvals.js";
import {
  codexLaunchVersionFact,
  codexPrereleaseNote,
  codexResumeKeepsSavedRoots,
  unknownCodexVersionAddDirWarning,
  type CodexVersionProbeResult,
} from "../domain/codex-version.js";
import {
  codexOmittedRootsWarning,
  codexRequestedPolicy,
  codexResumePolicyWarning,
  inspectCodexThreadSavedRoots,
  type CodexThreadSavedRoots,
} from "../domain/codex-thread-roots.js";
import { resolveCodexPrereviewWindowSeconds } from "../domain/readiness-timeout.js";

const CODEX_TYPES = new Set(["codex_id", "codex_last"]);
const SHELL_COMMANDS = new Set(["bash", "fish", "nu", "sh", "tmux", "zsh"]);

export { type ResumeResult };

interface CodexResumeOptions {
  roleMcp?: RoleMcpReader;
  prepareTeamWorkspace?: PrepareCodexTeamWorkspace;
  /** The seat's own topology folder, ready to write (its LEARNED.md and recap). Absent: no seat folder is added. */
  prepareSeatFolder?: PrepareCodexSeatFolder;
  /** The git metadata dirs a resumed seat may write (#2000's rule). Absent: none are added. */
  resolveGitAddDirs?: CodexGitAddDirResolver;
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  launchPath?: string;
  codexHome?: string;
  pollMs?: number;
  maxWaitMs?: number;
  /** How long a resume must still show Codex's screen before it counts (#5016). Default 1500 ms. */
  resumeSettleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  exec?: (cmd: string) => Promise<string>;
  /** #69: whether the installed Codex supports --no-daemon; absent keeps the existing invocation. */
  detectDaemonSupport?: CodexDaemonSupportDetector;
  /** #275: Codex's own answer on the plain floor's network default; absent keeps the existing invocation. */
  readNetworkDefault?: CodexNetworkDefaultReader;
  /** launch.codex_login_shell: true keeps Codex's own login shells for tool commands. Absent: off. */
  codexLoginShell?: () => boolean;
  verifyFilesystemPolicy?: CodexFilesystemVerifier;
  /** Ensure the managed Codex config (hooks, trust) just before a resume, as a runtime-adapter launch does, in the
   *  seat's own home when it has one. */
  ensureManagedConfig?: (codexHome?: string) => Promise<void>;
  /** #3385: then complete an openrig-core upgrade waiting in that home, before the resumed Codex starts, once no other
   *  Codex seat runs there (the seat's own home when it has one, as above). */
  upgradeCorePlugin?: (tmuxSessionName: string, codexHome?: string) => Promise<void>;
  /** Process rows for the idle-shell check; defaults to the OS listing. */
  listProcesses?: NativeProcessLister;
  /** The launch override that leaves the person's conversation plugin out of the resumed seat, for the Codex home it
   *  resumes in (`CodexRuntimeAdapter.conversationPluginOff`). Absent: none is added. */
  conversationPluginOff?: (
    codexHome: string | undefined,
    seat: { cwd: string; profile?: string },
    codexVersion?: CodexVersionProbeResult,
  ) => Promise<{ arg: string; notes: string[] }>;
  /** Installed Codex version for the seat's own binary and launch environment (#5016). */
  codexVersion?: (seat?: { cwd: string; codexHome?: string; launchWrapper?: readonly string[] }) => Promise<string | CodexVersionProbeResult | undefined>;
  /** The argument naming the person as the approvals reviewer, from the config files Codex loads for the seat
   *  (`CodexRuntimeAdapter.approvalsReviewerArg`). Absent: the floor and on-request name the person without that read. */
  approvalsReviewerArg?: (
    codexHome: string | undefined,
    seat: { cwd: string; profile?: string },
    approval: CodexLaunchApproval | undefined,
  ) => string;
}

export class CodexResumeAdapter {
  constructor(
    private tmux: TmuxAdapter,
    private options: CodexResumeOptions = {}
  ) {}

  canResume(resumeType: string | null, resumeToken: string | null): boolean {
    if (!resumeType || !CODEX_TYPES.has(resumeType)) return false;
    // codex_last does not need a token
    if (resumeType === "codex_last") return true;
    // codex_id needs a token
    if (!resumeToken) return false;
    return true;
  }

  async resume(
    tmuxSessionName: string,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    codexConfigProfile?: string | null,
    // OPR.0.4.8.3 Seam B: persisted resolved posture threaded from restore.
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    // 0.5.2-07: the seat's SPEC-pinned model. TRAILING param so existing positional callers that pass
    // resolvedPosture as the 6th arg stay correct; threaded so the legacy (non-pod-aware) restore boots
    // the resumed seat on its spec model, not the runtime default; absent → command byte-identical.
    model?: string | null,
    // #75: optional reasoning effort for the seat.
    effort?: string | null,
    nonInterruptive?: boolean,
    kernelAuthority?: boolean,
    teamPermissionDefault?: boolean,
    // The seat's own CODEX_HOME (member or rig `env:`). TRAILING; absent keeps the daemon's.
    seatCodexHome?: string,
    // The seat's own permission envelope, read live; it replaces the posture decision, as on the pod-aware path.
    codexPermissions?: CodexMemberPermissions,
    beforeNativeDispatch?: () => boolean,
    launchWrapper?: readonly string[],
    codexGuidance?: CodexGuidanceObservation,
    // The seat's node, as the Claude and Pi resume paths pass it: the launch then checks that the session is that node's,
    // and clears provider keys for a seat with its own account home. TRAILING; absent keeps the previous call.
    nodeId?: string,
    // The seat's account home this resume prepares for (seatCodexHome when it's the seat's account home), passed to the launch
    // as is, as the fresh launch and the Pi resume pass theirs: a selection recorded during preparation then can't move the
    // launch to a home that wasn't prepared. TRAILING; absent, the launch reads the seat's selection itself, as before.
    accountHome?: string,
  ): Promise<ResumeResult> {
    if (!this.canResume(resumeType, resumeToken)) {
      return { ok: false, code: "no_resume", message: "Codex resume not available" };
    }
    const wrapped = launchWrapper?.length ? launchWrapper : undefined;
    if (wrapped && !this.options.seatLaunchEnvironment) {
      return { ok: false, code: "resume_failed", message: "launch_wrapper support unavailable; no agent started." };
    }
    // A filesystem envelope that lets the seat write its working folder names its git dirs as writable, as its launch does.
    const permissions = codexPermissions && "filesystem" in codexPermissions
      ? withSeatGitDirs(codexPermissions, await this.options.resolveGitAddDirs?.(cwd) ?? [], cwd) : codexPermissions;
    const filesystem = permissions && "filesystem" in permissions ? permissions : undefined;
    const codexHome = seatCodexHome ?? this.options.codexHome ?? (filesystem ? resolveCodexFilesystemHome() : undefined);
    let policyWarning: string | undefined;
    if (filesystem) {
      try {
        const verified = await (this.options.verifyFilesystemPolicy ?? verifyCodexFilesystemPolicy)({ permissions: filesystem, cwd, codexHome, launchPath: this.options.launchPath, launchWrapper,
          codexConfigProfile: codexConfigProfile?.trim() || undefined, ...(codexGuidance ? { guidance: codexGuidance } : {}) });
        if (!verified.ok) return { ok: false, code: "resume_failed", message: verified.error };
        if (!verified.verified) policyWarning = codexPolicyWarning(verified.reason);
      } catch { policyWarning = codexPolicyWarning("Native Codex configuration reader failed"); }
    }

    // Only a seat's own home is passed on, so a call for a seat without one is exactly as before.
    await (seatCodexHome ? this.options.ensureManagedConfig?.(seatCodexHome) : this.options.ensureManagedConfig?.());
    await this.options.upgradeCorePlugin?.(tmuxSessionName, seatCodexHome);

    if (codexConfigProfile?.trim()) {
      const { verifyCodexProfileLoads } = await import("../domain/codex-profile-preflight.js");
      const execFn = this.options.exec ?? ((cmd: string) => execRuntimeProbe("codex.resume.profile_preflight", cmd,
        { cwd, env: { ...process.env, ...(codexHome ? { CODEX_HOME: codexHome } : {}), ...(this.options.launchPath !== undefined ? { PATH: this.options.launchPath } : {}) } }));
      const probeResult = await verifyCodexProfileLoads(codexConfigProfile, execFn, undefined, codexHome);
      if (!probeResult.ok) {
        return {
          ok: false,
          code: "resume_failed",
          message: `Profile preflight failed: ${probeResult.error}${probeResult.migrationHint ? `\n  Fix: ${probeResult.migrationHint}` : ""}`,
        };
      }
    }

    // #69: detect for the Codex the restored pane runs (its cwd, the launch PATH).
    const daemonSupport = this.options.detectDaemonSupport
      ? await (seatCodexHome ? this.options.detectDaemonSupport(cwd, seatCodexHome) : this.options.detectDaemonSupport(cwd)) : undefined;
    if (daemonSupport?.kind === "unknown") {
      return { ok: false, code: "resume_failed", message: unknownDaemonSupportMessage(daemonSupport.detail) };
    }

    const profileArg = codexConfigProfile ? ` -p ${shellQuote(codexConfigProfile)}` : "";
    const choice = permissions ? codexMemberLaunch(permissions) : undefined;
    const rawPosture = choice ? profileArg + choice.args : codexPostureArg(profileArg, process.env, resolvedPosture);
    const unverifiedGuidance = wrapped ? "the launch wrapper can change the effective configuration"
      : profileArg && (choice || rawPosture === profileArg) ? `the launch selects Codex profile ${codexConfigProfile}`
      : undefined;
    if (codexGuidance && unverifiedGuidance) codexGuidance.configuration = { reason: unverifiedGuidance };
    const appliedLaunch = choice ? choice.observation : observeCodexSandbox(rawPosture);
    if (policyWarning) appliedLaunch.reason = policyWarning;
    const resolvedAccountHome = (accountHome || undefined)
      ?? (nodeId ? this.options.seatLaunchEnvironment?.accountHome?.(nodeId, "codex") : undefined);
    const effectiveCodexHome = resolvedAccountHome ?? codexHome;
    const rawVersion = this.options.codexVersion
      ? await this.options.codexVersion({
          cwd,
          codexHome: effectiveCodexHome,
          ...(wrapped ? { launchWrapper: wrapped } : {}),
        }).catch((error: unknown): CodexVersionProbeResult => ({
          error: (error instanceof Error ? error.message : String(error)).split("\n")[0],
        }))
      : undefined;
    const codexVersionResult: CodexVersionProbeResult = typeof rawVersion === "string"
      ? { value: rawVersion }
      : (rawVersion ?? {});
    const omitResumeAddDirs = codexResumeKeepsSavedRoots(codexVersionResult.value);
    // Codex 0.149.0 and later refuse untrusted in any form, so the resume says so instead of stopping at Codex's argument check.
    if (permissions?.approval === "untrusted" && codexRetiredUntrusted(codexVersionResult.value)) {
      return { ok: false, code: "resume_failed", message: codexUntrustedRetiredRefusal(codexVersionResult.value!.trim()) };
    }
    const workspaceWriteMember = permissions && !("filesystem" in permissions) && permissions.sandbox === "workspace-write"
      ? permissions : undefined;
    // #5016, as the managed resume: on Codex >= 0.178.0 an envelope with no writable roots of its own (stored [] or left
    // out) leaves the key out, so Codex restores the conversation's saved roots; a nonempty list replaces them.
    const posture = omitResumeAddDirs && workspaceWriteMember
      ? profileArg + codexResumeEnvelopeArgs(codexMemberEnvelope(workspaceWriteMember)) : rawPosture;
    const explicitResumeRoots = omitResumeAddDirs && workspaceWriteMember?.writable_roots?.length
      ? [...workspaceWriteMember.writable_roots] : undefined;
    const conversationPlugin = await this.options.conversationPluginOff?.(
      codexHome,
      { cwd, ...(codexConfigProfile ? { profile: codexConfigProfile } : {}) },
      this.options.codexVersion ? codexVersionResult : undefined,
    ) ?? { arg: "", notes: [] };
    // The floor and on-request name the person as the approvals reviewer, unless the seat's Codex config names one.
    const approval: CodexLaunchApproval | undefined = permissions ? permissions.approval
      : codexNetworkDefaultApplies(appliedLaunch) ? "floor" : undefined;
    const reviewerArg = this.options.approvalsReviewerArg
      ? this.options.approvalsReviewerArg(effectiveCodexHome, { cwd, ...(codexConfigProfile ? { profile: codexConfigProfile } : {}) }, approval)
      : codexReviewerArg(approval, []);
    const postureArg = posture + operationalLaunchArg("codex", choice ? { nonInterruptive }
      : { kernelAuthority, teamPermissionDefault, nonInterruptive, launchPosture: resolvedPosture }) + conversationPlugin.arg + reviewerArg;
    const readNetworkDefault = this.options.readNetworkDefault;
    const networkArg = choice ? "" : await codexNetworkDefaultArg(readNetworkDefault,
      appliedLaunch, cwd, tmuxSessionName, unverifiedGuidance ? undefined : codexGuidance, seatCodexHome);
    await readCodexGuidanceIfNeeded(codexGuidance, { cwd, codexHome, launchPath: this.options.launchPath });
    const teamWorkspaceRoots = !choice && teamPermissionDefault && !codexConfigProfile?.trim()
      && appliedLaunch.state === "observed" && appliedLaunch.value === "workspace-write"
      ? codexTeamWorkspaceRoots(this.options.prepareTeamWorkspace, tmuxSessionName).roots : [];
    const workspaceArg = teamWorkspaceRoots.map((root) => ` --add-dir ${shellQuote(root)}`).join("");
    // The seat's own writable roots, as a launch gets them: its git metadata dirs (so it can still commit) and its topology
    // folder (its LEARNED.md and recap). Only on the plain workspace-write floor: a named profile here isn't checked for
    // read-only, and Codex refuses a writable root under one, so it gets none. After the conversation id, so the resume
    // proof reads the id even from a path with a space. -C names the seat's directory, as a fresh launch does: without it, a
    // conversation recorded in another directory makes Codex ask which one to use.
    const plainFloor = !codexConfigProfile?.trim() && appliedLaunch.state === "observed" && appliedLaunch.value === "workspace-write";
    const ownRoots = plainFloor
      ? [...(await this.options.resolveGitAddDirs?.(cwd) ?? []), this.options.prepareSeatFolder?.(tmuxSessionName)] : [];
    const roleMcp = this.options.roleMcp?.(nodeId, "codex") ?? { args: [], warnings: [] };
    const expectedAddDirs = [...teamWorkspaceRoots, ...ownRoots].filter((root): root is string => !!root);
    const threadId = resumeType === "codex_id" ? resumeToken?.trim() || undefined : undefined;
    const prerelease = expectedAddDirs.length > 0 ? codexPrereleaseNote("resume", codexVersionResult.value) : undefined;
    const resumeWarnings: string[] = prerelease ? [prerelease] : [];
    if (omitResumeAddDirs) {
      const codexVersion = codexVersionResult.value ?? "0.178.0";
      // codex_last resumes whichever conversation Codex picks for --last, so what it restores isn't checked here.
      const saved: CodexThreadSavedRoots = wrapped
        ? { state: "unavailable", reason: "launch_wrapper may change the effective CODEX_HOME" }
        : !threadId
          ? { state: "unavailable", reason: "Codex itself picks the conversation --last resumes" }
          : inspectCodexThreadSavedRoots(
              threadId,
              effectiveCodexHome ?? this.options.seatLaunchEnvironment?.codexProbeContext?.().codexHome ?? resolveCodexFilesystemHome(),
              cwd,
            );
      const missingRootsNote = codexOmittedRootsWarning({ codexVersion, threadId, cwd, expectedRoots: expectedAddDirs, saved,
        ...(explicitResumeRoots ? { replacedBy: explicitResumeRoots } : {}) });
      if (missingRootsNote) resumeWarnings.push(missingRootsNote);
      const policyNote = threadId ? codexResumePolicyWarning({ codexVersion, threadId, saved, requested: codexRequestedPolicy(postureArg + networkArg) }) : undefined;
      if (policyNote) resumeWarnings.push(policyNote);
    } else if (this.options.codexVersion) {
      const unknownVersionNote = unknownCodexVersionAddDirWarning("resume", codexVersionResult, {
        keptAddDirs: expectedAddDirs.length > 0,
      });
      if (unknownVersionNote) resumeWarnings.push(unknownVersionNote);
    }
    const cmd = buildCodexResumeCore(
      resumeToken ?? "",
      codexConfigProfile,
      resumeType === "codex_last",
      omitResumeAddDirs ? undefined : workspaceArg.trim() || undefined,
      resolvedPosture,
      model,
      `${postureArg}${networkArg}${this.options.codexLoginShell?.() ? "" : codexNonLoginShellArg}`,
      daemonSupport?.kind === "supported",
      effort,
    ) + ` -C ${shellQuote(cwd)}` + (omitResumeAddDirs ? "" : ownRoots.filter((root): root is string => !!root).map((root) => ` --add-dir ${shellQuote(root)}`).join(""))
      + roleMcp.args.map(arg => ` ${shellQuote(arg)}`).join("");

    const launchEnv = [this.options.launchPath !== undefined ? `PATH=${shellQuote(this.options.launchPath)}` : "", codexHome ? `CODEX_HOME=${shellQuote(codexHome)}` : ""].filter(Boolean);
    let correctionWarning: string | undefined;
    const staged = this.options.seatLaunchEnvironment
      // #3703 (Root, 12-08): a failed correction for a selected account home or a wrapper starts with a warning, not a refusal.
      ? await this.options.seatLaunchEnvironment.command(tmuxSessionName, cmd, { codexCwd: cwd, runtime: "codex", prereviewWindowSeconds: resolveCodexPrereviewWindowSeconds(), ...(nodeId ? { nodeId } : {}), ...(accountHome !== undefined ? { accountHome } : {}), ...((filesystem ? codexHome : seatCodexHome) ? { codexHome: filesystem ? codexHome : seatCodexHome } : {}), ...(wrapped ? { launchWrapper: wrapped } : {}),
          startOnFailedCorrection: (warning: string) => { correctionWarning = warning; } })
      : launchEnv.length ? `env ${launchEnv.join(" ")} ${cmd}` : cmd;
    if (beforeNativeDispatch && !beforeNativeDispatch()) return { ok: false, code: "attention_required", message: "Selected history changed during Codex resume preparation; no native command was sent." };
    // The staged script execs Codex, so Codex replaces the staging shell and the pane's foreground is Codex (#4731).
    const textResult = beforeNativeDispatch
      ? await this.tmux.sendShellCommand(tmuxSessionName, staged, () => { if (!beforeNativeDispatch()) throw new Error("Selected history changed before Codex resume input"); }, { execInScript: true })
      : await this.tmux.sendShellCommand(tmuxSessionName, staged, undefined, { execInScript: true });
    if (!textResult.ok) {
      return { ok: false, code: "resume_failed", message: textResult.message };
    }

    const result = await this.verifyResume(tmuxSessionName);
    // The same launch facts the managed launch records for a printed recovery command: daemon choice, the plain floor's
    // network decision and this binary's version. No probe, no fact.
    const networkDecided = !choice && readNetworkDefault !== undefined && codexNetworkDefaultApplies(appliedLaunch);
    const launchFacts: AppliedLaunchObservation = { ...appliedLaunch,
      ...(daemonSupport ? { daemonOptOut: daemonSupport.kind === "supported" } : {}),
      ...(networkDecided ? { networkOverride: networkArg !== "" } : {}), ...codexLaunchVersionFact(codexVersionResult) };
    const notes = [...(policyWarning ? [policyWarning] : []), ...(correctionWarning ? [correctionWarning] : []), ...conversationPlugin.notes, ...resumeWarnings, ...roleMcp.warnings];
    if (result.ok) return { ...result, appliedLaunch: launchFacts, ...(notes.length ? { warnings: notes } : {}) };
    // A resume that didn't complete (such as one held at the hook review an older Codex can't skip) keeps the launch's notes.
    return notes.length ? { ...result, warnings: [...(result.warnings ?? []), ...notes] } : result;
  }

  /** #5016: Codex 0.178.0 and later draw their header and composer before their pre-resume checks, then print a refusal
   *  ("Cannot confirm --add-dir in the current workspace before resuming.") and exit: 0.5 to 0.7 s later on Linux. A
   *  resume counts only when Codex still shows its screen after the settle time; a pane back at its shell doesn't. */
  private async stillResumed(tmuxSessionName: string, sleepFn: (ms: number) => Promise<void>): Promise<boolean> {
    await sleepFn(this.options.resumeSettleMs ?? 1_500);
    const command = await this.tmux.getPaneCommand(tmuxSessionName);
    const content = (await this.tmux.capturePaneContent(tmuxSessionName, 40)) ?? "";
    const settled = assessNativeResumeProbe({ runtime: "codex", paneCommand: command, paneContent: content });
    if (settled.status === "resumed") return true;
    if (!command || SHELL_COMMANDS.has(command)) return false;
    const process = await verifyCodexPaneProcess({ target: tmuxSessionName,
      tmux: this.tmux as { getPanePid(target: string): Promise<number | null> }, listProcesses: this.options.listProcesses });
    return Boolean(process) && assessNativeResumeProbe({ runtime: "codex", paneCommand: command, paneContent: content,
      codexProcessVerified: true }).status === "resumed";
  }

  // Mirrors ClaudeResumeAdapter.verifyResume: poll the pane, run the native
  // probe, return resumed / retry_fresh / attention_required / resume_failed
  // based on observable runtime state. The `attention_required` outcome
  // (Codex auth refusal — stored OAuth token can no longer be refreshed)
  // closes the deferral recorded by the lifecycle scenario matrix slice.
  private async verifyResume(tmuxSessionName: string): Promise<ResumeResult> {
    const pollMs = this.options.pollMs ?? 200;
    const maxWaitMs = this.options.maxWaitMs ?? 5_000;
    const sleepFn = this.options.sleep ?? sleep;
    const attempts = Math.max(1, Math.floor(maxWaitMs / Math.max(pollMs, 1)) + 1);
    let idleShellRejected = false;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const paneCommand = await this.tmux.getPaneCommand(tmuxSessionName);
      const paneContent = (await this.tmux.capturePaneContent(tmuxSessionName, 40)) ?? "";
      let probe = assessNativeResumeProbe({
        runtime: "codex",
        paneCommand,
        paneContent,
      });

      if (probe.code === "returned_to_shell" || probe.code === "awaiting_runtime") {
        const returnedToShell = probe.code === "returned_to_shell" && paneCommand && SHELL_COMMANDS.has(paneCommand);
        const idleShell = returnedToShell && await verifyPaneIdleShell({ target: tmuxSessionName, tmux: this.tmux,
          ...(this.options.listProcesses ? { listProcesses: this.options.listProcesses } : {}) });
        // A failed proof records that the foreground changed or was occupied by a wrapper; a later stable shell
        // sample must not erase that uncertainty for this resume attempt.
        if (returnedToShell && !idleShell) idleShellRejected = true;
        const process = idleShell ? null : await verifyCodexPaneProcess({ target: tmuxSessionName,
          tmux: this.tmux as { getPanePid(target: string): Promise<number | null> }, listProcesses: this.options.listProcesses });
        if (process) {
          const currentPaneCommand = await this.tmux.getPaneCommand(tmuxSessionName);
          const currentPaneContent = (await this.tmux.capturePaneContent(tmuxSessionName, 40)) ?? "";
          probe = assessNativeResumeProbe({ runtime: "codex", paneCommand: currentPaneCommand,
            paneContent: currentPaneContent, codexProcessVerified: true });
        }
      }

      if (probe.code === "no_saved_session") {
        return {
          ok: false,
          code: "retry_fresh",
          message: "Codex resume failed: no saved session found for the requested token",
        };
      }

      // Codex auth-refusal is alive-but-recoverable: the stored access token
      // can no longer be refreshed. Surface evidence (last 12 pane lines) so
      // the operator/UI can decide whether to `codex login` and continue, or
      // mark the seat permanently rebuilt. Mirror Claude's evidence shape.
      if (probe.status === "attention_required") {
        return {
          ok: false,
          code: "attention_required",
          message: probe.detail,
          evidence: paneContent.split("\n").slice(-12).join("\n"),
        };
      }

      if (probe.status === "resumed") {
        if (await this.stillResumed(tmuxSessionName, sleepFn)) return { ok: true };
        continue;
      }

      if (attempt < attempts - 1) {
        await sleepFn(pollMs);
      }
    }

    const finalCommand = await this.tmux.getPaneCommand(tmuxSessionName);
    const finalContent = (await this.tmux.capturePaneContent(tmuxSessionName, 40)) ?? "";
    let finalProbe = assessNativeResumeProbe({
      runtime: "codex",
      paneCommand: finalCommand,
      paneContent: finalContent,
    });
    const finalIdleObservation = finalCommand && SHELL_COMMANDS.has(finalCommand)
      ? await verifyPaneIdleShell({ target: tmuxSessionName, tmux: this.tmux,
        ...(this.options.listProcesses ? { listProcesses: this.options.listProcesses } : {}) })
      : false;
    const finalIdleShell = finalIdleObservation && !idleShellRejected;

    if (finalProbe.code === "returned_to_shell" || finalProbe.code === "awaiting_runtime") {
      const process = finalIdleShell ? null : await verifyCodexPaneProcess({ target: tmuxSessionName,
        tmux: this.tmux as { getPanePid(target: string): Promise<number | null> }, listProcesses: this.options.listProcesses });
      if (process) {
        const currentFinalCommand = await this.tmux.getPaneCommand(tmuxSessionName);
        const currentFinalContent = (await this.tmux.capturePaneContent(tmuxSessionName, 40)) ?? "";
        finalProbe = assessNativeResumeProbe({ runtime: "codex", paneCommand: currentFinalCommand,
          paneContent: currentFinalContent, codexProcessVerified: true });
      }
    }

    // The final native observation can carry the same positive evidence as a
    // loop observation. Preserve it before the generic shell/timeout fallback.
    if (finalProbe.code === "no_saved_session") {
      return {
        ok: false,
        code: "retry_fresh",
        message: "Codex resume failed: no saved session found for the requested token",
      };
    }

    if (finalProbe.status === "attention_required") {
      return {
        ok: false,
        code: "attention_required",
        message: finalProbe.detail,
        evidence: finalContent.split("\n").slice(-12).join("\n"),
      };
    }

    if (finalProbe.status === "resumed") {
      return { ok: true };
    }

    if (finalCommand && SHELL_COMMANDS.has(finalCommand)) {
      // A shell label alone isn't a return to the shell: a launch script still starting Codex holds the pane the
      // same way. Only a proven, stable idle shell ends the resume; anything else keeps the launch for attention.
      if (finalIdleShell) {
        return {
          ok: false,
          code: "retry_fresh",
          message: "Codex resume failed: pane returned to shell instead of entering Codex",
        };
      }
      return {
        ok: false,
        code: "attention_required",
        message: "Codex resume could not be verified; launch retained: the pane shows a shell that isn't a proven idle shell, so a launch script may still be starting Codex.",
        evidence: finalContent.split("\n").slice(-12).join("\n"),
      };
    }

    // The staged launch execs Codex (#4731), so a resume still drawing, or waiting at one of Codex's own screens (workspace
    // trust, hook review, model selection, an update), holds the pane as Codex rather than behind a shell label.
    // Unconfirmed isn't failed: as at the managed resume's bound, the launch is kept for attention. A failed resume would
    // have restore stop the session as a blank agent, though a person could answer the screen.
    if (finalProbe.status === "inconclusive") {
      return {
        ok: false,
        code: "attention_required",
        message: finalProbe.code === "awaiting_runtime"
          ? "Codex resume could not be verified; launch retained: the pane's foreground isn't a shell, and Codex hasn't shown its interactive screen, so it may still be starting."
          : `Codex resume could not be verified; launch retained: ${finalProbe.detail}`,
        evidence: finalContent.split("\n").slice(-12).join("\n"),
      };
    }

    return {
      ok: false,
      code: "resume_failed",
      message: "Codex resume failed: timed out waiting for Codex to become active",
    };
  }
}
