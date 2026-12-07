import type { RunnerGrantLaunch } from "../domain/runner-grant-launch.js";
// OPR.0.4.6.PI1 FR-6 — Pi seat resume (mirrors codex-resume.ts).
//
// Resume is HONEST session-file continuation: relaunch the pi-runner with
// `--session <persisted sessionFile>` (exact file resume — NEVER `--resume`,
// which opens an interactive picker and is forbidden in managed paths). The
// seat never claims warm-process resume (BR-6 / architecture rule 15
// posture). A missing session file returns `retry_fresh`, which the restore
// orchestrator maps to the awaiting-decision stop-and-ask — never a silent
// fresh start.

import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { sameSessionFile } from "./same-session-file.js";
import type { TmuxAdapter } from "./tmux.js";
import { shellQuote } from "./shell-quote.js";
import { renderWindowsLaunch } from "./windows-launch.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import type { ResumeResult } from "./claude-resume.js";
import { piTrust, yoloEnabled } from "./yolo-mode.js";
import {
  piSeatPaths, parsePiRunnerState, buildPiRunnerCommand, buildPendingRunnerState, type RunnerRuntime, type PiRunnerLaunchOpts,
} from "./pi-runner-protocol.js";
import { observePiResourceTrust, observeOmpApprovalMode } from "../domain/permission-drift.js";

export { type ResumeResult };

export interface PiResumeFsOps {
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
}

interface PiResumeOptions {
  /** Core resolves the registered restore binding; the runner never supplies it. */
  runnerGrant?: (session: string, runId: string, cwd: string) => Promise<RunnerGrantLaunch>;
  /** Resolve the persisted/configured account without relying on live tmux metadata. */
  accountHomeForSession?: (session: string) => string | undefined;
  stateRootForSession?: (session: string) => string;
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  pollMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  trustPosture?: "approve" | "no-approve";
  /** Launch-attempt id minting (tests inject; defaults to randomUUID). */
  newLaunchId?: () => string;
  /** OPR.0.7.0.2: whether usage.pi_cost_facts is on, read at each resume (absent = off). */
  usageFactsEnabled?: () => boolean;
  /** OPR.0.7.0.2 K4: whether usage.pi_openrouter_charge is on, read at each resume (absent = off). */
  openRouterChargeEnabled?: () => boolean;
  /** The daemon's PATH, which its runtime probe used. The runner looks the runtime up there before the pane's PATH. */
  launchPath?: string;
}

export class PiResumeAdapter {
  protected readonly runtime: RunnerRuntime = "pi";
  /** Operator-facing name in resume messages; Pi keeps main's wording. */
  private get label(): string { return this.runtime === "pi" ? "Pi" : "OMP"; }
  constructor(
    private tmux: TmuxAdapter,
    private fs: PiResumeFsOps,
    private paths: { stateRoot: string; runnerEntryPath: string },
    private options: PiResumeOptions = {},
  ) {}

  canResume(resumeType: string | null, resumeToken: string | null): boolean {
    return resumeType === `${this.runtime}_session_file` && !!resumeToken;
  }

  async resume(
    tmuxSessionName: string,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    model?: string | null,
    // OPR.0.4.8.3 Seam B: persisted resolved posture (resource-trust wording for Pi).
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    // The seat's resolved effort, forwarded to the child on resume.
    effort?: string | null,
    launchWrapper?: readonly string[],
    beforeNativeDispatch?: () => boolean,
  ): Promise<ResumeResult> {
    if (!this.canResume(resumeType, resumeToken)) {
      return { ok: false, code: "no_resume", message: `${this.label} resume not available` };
    }
    const selectionChanged = () => ({ ok: false as const, code: "attention_required", message: "Selected history changed; no further runner resume input is authorized." });
    if (beforeNativeDispatch && !beforeNativeDispatch()) return selectionChanged();
    const wrapped = launchWrapper?.length ? launchWrapper : undefined;
    if (wrapped && (this.runtime !== "pi" || !this.options.seatLaunchEnvironment)) {
      return { ok: false, code: "resume_failed", message: "launch_wrapper support unavailable; no agent started." };
    }
    const sessionFile = resumeToken!;

    if (!this.fs.exists(sessionFile)) {
      // The honest zero-session outcome: the caller's retry_fresh mapping
      // realizes the awaiting-decision stop-and-ask (BR-6).
      return { ok: false, code: "retry_fresh", message: `${this.label} resume failed: the persisted session file no longer exists` };
    }

    let resolvedWrapper: string[] | undefined;
    if (wrapped) {
      try {
        resolvedWrapper = this.options.seatLaunchEnvironment!.resolveLaunchWrapper(wrapped);
      } catch {
        return { ok: false, code: "resume_failed", message: "launch_wrapper unavailable; no agent started." };
      }
    }

    const seat = piSeatPaths(this.options.stateRootForSession?.(tmuxSessionName) ?? this.paths.stateRoot, tmuxSessionName);
    this.fs.mkdirp(seat.agentDir);
    this.fs.mkdirp(seat.sessionsDir);

    // Launch-attempt scoping (guard fold): overwrite any stale sidecar from a
    // prior runner instance BEFORE typing the command; verifyResume trusts
    // only states stamped with THIS attempt's launchId. Read the prior record
    // at the write boundary to retain the latest durable catch-up cursor.
    const launchId = (this.options.newLaunchId ?? (() => randomUUID()))();
    let authority: RunnerGrantLaunch | undefined;
    let authorityUnavailable = false;
    let dispatchedWithoutAuthority = false;
    try { authority = await this.options.runnerGrant?.(tmuxSessionName, launchId, cwd); }
    catch { authorityUnavailable = true; }
    let launchSucceeded = false;
    try {

      const trust = this.runtime === "omp"
        ? (yoloEnabled(process.env, resolvedPosture) ? "approve" : "no-approve")
        : piTrust(this.options.trustPosture, process.env, resolvedPosture);
      const appliedLaunch = this.runtime === "omp"
        ? observeOmpApprovalMode(`--approval-mode ${trust === "approve" ? "yolo" : "always-ask"}`)
        : observePiResourceTrust(trust);
      let nodeId: string | undefined;
      if (this.runtime === "pi" && this.options.seatLaunchEnvironment) {
        try { nodeId = await this.tmux.getSessionEnv(tmuxSessionName, "OPENRIG_NODE_ID") ?? undefined; }
        catch { /* Account-free resume retains best-effort identity correction. */ }
      }
      const accountHome = this.runtime === "pi" ? this.options.accountHomeForSession?.(tmuxSessionName)
        ?? (nodeId ? this.options.seatLaunchEnvironment?.accountHome(nodeId, this.runtime) : undefined) : undefined;
      if (!nodeId && this.runtime === "pi" && (accountHome || this.fs.exists(`${seat.agentDir}/.openrig-account`))) {
        return { ok: false, code: "resume_failed", message: "Pi resume needs seat identity to preserve its selected account; restore identity and retry resume." };
      }
      if (!nodeId && this.runtime === "pi" && this.options.seatLaunchEnvironment) console.warn("[pi-resume] Seat identity unavailable; account-free resume continues with best-effort routing.");
      const runnerOpts: PiRunnerLaunchOpts = {
        accountHome,
        runtime: this.runtime,
        runnerEntryPath: this.paths.runnerEntryPath,
        sessionName: tmuxSessionName,
        stateRoot: this.options.stateRootForSession?.(tmuxSessionName) ?? this.paths.stateRoot,
        cwd,
        // The model declaration must survive resume: the runner's provider-key
        // allowlist keys off the declared provider (VM leg finding).
        model: model ?? undefined,
        thinking: this.runtime === "pi" || this.runtime === "omp" ? effort ?? undefined : undefined,
        // OPR.0.4.8.2: Pi RESOURCE TRUST (not a permission policy). Same decision as the launch path:
        // YOLO forces `approve` on every restored seat; otherwise the configured posture.
        trust,
        sessionFile,
        launchId,
        usageFacts: this.runtime === "pi" && (this.options.usageFactsEnabled?.() ?? false),
        openRouterCharge: this.runtime === "pi" && (this.options.openRouterChargeEnabled?.() ?? false),
        ...(resolvedWrapper ? { launchWrapper: resolvedWrapper } : {}),
      };
      const cmd = buildPiRunnerCommand({ ...runnerOpts, launchPath: this.options.launchPath });
      // The last resort, for a staging path too long to use, must stay short: it leaves out the daemon PATH and
      // keeps the pane's own lookup, as before.
    const runnerCommand = process.platform === "win32" ? `${shellQuote(process.execPath)} ${cmd.slice("node ".length)}` : cmd;
    const bareCommand = process.platform === "win32" ? renderWindowsLaunch(runnerCommand, {}) : buildPiRunnerCommand(runnerOpts);
    const beforeInput = () => {
      if (beforeNativeDispatch && !beforeNativeDispatch()) throw new Error("Selected history changed before runner resume input");
      const prior = this.fs.exists(seat.runnerStatePath) ? parsePiRunnerState(this.readSafe(seat.runnerStatePath)) : null;
      this.fs.writeFile(seat.runnerStatePath, JSON.stringify(buildPendingRunnerState(launchId, new Date().toISOString(), prior)));
    };
      const fallback = bareCommand;
      let command = this.runtime === "pi" && this.options.seatLaunchEnvironment
        ? await this.options.seatLaunchEnvironment.command(tmuxSessionName, runnerCommand, { runtime: this.runtime, nodeId, accountHome, ...(authority ? { generation: authority.generation } : {}) })
        : cmd;
      const originalCommand = command;
      if (authority) command = authority.wrap(command);
      // Short commands retain the direct path; long commands exec from a private script.
      let textResult = await this.tmux.sendShellCommand(tmuxSessionName, command, beforeInput, { stageIfLong: true, execInScript: true });
      if (!textResult.ok && textResult.code === "launch_path_too_long" && authority && command !== originalCommand) {
        try { await authority.finish(false); } catch { /* optional authority cleanup cannot prevent the original resume */ }
        authority = undefined; authorityUnavailable = true;
        textResult = await this.tmux.sendShellCommand(tmuxSessionName, originalCommand, beforeInput, { stageIfLong: true, execInScript: true });
      }
      if (!textResult.ok && textResult.code === "launch_path_too_long" && originalCommand !== fallback && accountHome === undefined) {
        textResult = await this.tmux.sendShellCommand(tmuxSessionName, fallback, beforeInput, { stageIfLong: true, execInScript: true });
      }
      if (!textResult.ok) {
        // The pre-input hook refusing means the selected history changed: nothing was typed, and the
        // caller must ask again rather than treat this as a failed resume.
        return textResult.code === "selection_changed"
          ? { ok: false, code: "attention_required", message: textResult.message }
          : { ok: false, code: "resume_failed", message: textResult.message };
      }
      try { authority?.dispatched(); }
      catch {
        try { await authority?.finish(false); } catch { /* native dispatch already happened; never replay */ }
        authority = undefined; authorityUnavailable = true; dispatchedWithoutAuthority = true;
      }
      const result = await this.verifyResume(tmuxSessionName, sessionFile, launchId);
      launchSucceeded = result.ok;
      return result.ok ? { ...result, appliedLaunch,
        ...(authorityUnavailable ? { warnings: [dispatchedWithoutAuthority
          ? "Native command dispatched; run-bound reporting could not be confirmed. Cleanup of its grant was attempted; nothing was replayed."
          : "Run-bound reporting unavailable; using existing unbound install-token reporting."] } : {}) } : result;
    } finally {
      try { await authority?.finish(launchSucceeded); } catch { /* optional reporting cannot turn a completed resume into failure */ }
    }
  }

  // Poll the runner's launch-scoped sidecar ONLY — never stale pane
  // scrollback (a prior instance's READY/ERROR markers survive in the pane,
  // and a prior resume of the SAME file would even match; guard fold,
  // code-review). Resumed = THIS attempt's sidecar is
  // ready AND names exactly the requested session file.
  private async verifyResume(tmuxSessionName: string, sessionFile: string, launchId: string): Promise<ResumeResult> {
    const pollMs = this.options.pollMs ?? 250;
    const maxWaitMs = this.options.maxWaitMs ?? 15_000;
    const sleepFn = this.options.sleep ?? sleep;
    const attempts = Math.max(1, Math.floor(maxWaitMs / Math.max(pollMs, 1)) + 1);

    for (let attempt = 0; attempt < attempts; attempt++) {
      const { runnerStatePath } = piSeatPaths(this.options.stateRootForSession?.(tmuxSessionName) ?? this.paths.stateRoot, tmuxSessionName);
      const state = this.fs.exists(runnerStatePath) ? parsePiRunnerState(this.readSafe(runnerStatePath)) : null;

      if (state?.launchId === launchId) {
        if (state.exited) {
          const paneContent = (await this.tmux.capturePaneContent(tmuxSessionName, 40)) ?? "";
          return {
            ok: false,
            code: "resume_failed",
            message: `${this.label} resume failed: the runner exited (code ${state.exited.code ?? "unknown"})`,
            evidence: paneContent.split("\n").slice(-12).join("\n"),
          } as ResumeResult;
        }
        if (state.ready) {
          if (!sameSessionFile(state.sessionFile, sessionFile)) {
            return {
              ok: false,
              code: "resume_failed",
              message: `${this.label} resume failed: the runner is ready but does not report the requested session file`,
            };
          }
          return { ok: true };
        }
      }

      if (attempt < attempts - 1) {
        await sleepFn(pollMs);
      }
    }

    return {
      ok: false,
      code: "resume_failed",
      message: `${this.label} resume failed: timed out waiting for the runner to prove the requested session`,
    };
  }

  private readSafe(path: string): string {
    try {
      return this.fs.readFile(path);
    } catch {
      return "";
    }
  }
}
