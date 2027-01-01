import os from "node:os";
import { shellQuote } from "../adapters/shell-quote.js";
import fs from "node:fs";
import nodePath from "node:path";
import type { SessionRegistry } from "./session-registry.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import {
  CodexThreadIdResolver,
  defaultResolveHomeDirByPid,
  readCodexThreadIdFromCandidateHomes,
  type ResolveHomeDirByPid,
  type CodexCaptureReporter,
} from "./codex-thread-id.js";
import {
  assessNativeResumeProbe,
  buildNativeResumeCommand,
  isProbeShellReady,
} from "./native-resume-probe.js";
import { runAsyncSite } from "./sync-site-wrap.js";
import { isClaudeSidecarFromEarlierProcess, type ResumeTokenCaptureDeps } from "./resume-token-capture.js";
import { mergeNativeProcessEvidence, nativeProcessEvidence, observeClaudePaneRuntime, listNativeProcessesOrThrow, listNativeProcesses, type NativeProcessLister } from "./native-process-lineage.js";
import { validateResumeToken } from "./resume-token-validation.js";
import { readProcessTable, readProcessTableCensusNow } from "./process-table.js";
import type { HomeRuntime } from "./seat-runtime-home.js";
import { readSeatClaudeMcp, type ClaudeMcp } from "./claude-mcp.js";
import { ObservationPass } from "./process-observation-pass.js";
import { observeSolePane } from "./pane-binding-observation.js";
import { communityHarnessOf } from "./built-in-runtimes.js";

export interface ResumeRefreshSession {
  /** The seat, when known, so its own runtime home is read. */
  nodeId?: string;
  sessionId: string;
  sessionName: string;
  runtime: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  cwd?: string | null;
  /** The community harness this session was launched for, when one was. */
  communityHarness?: string | null;
}

/** The process a later proof of a conversation was read from: its start time, its pid when the reader has it, and the
 *  conversation read from it (`token`), which the settle compares with the launch's requested one. */
export type ProvenProcess = { pid?: number; startedAt: string; shellStartedAt?: string; token?: string };
type CodexProofSeen = { panePid?: number; pid?: number; startedAt?: string; shellStartedAt?: string };
type ResumeProcess = { pid: number; ppid: number; command: string; startedAt?: string; platform?: "win32" };

interface ResumeMetadataRefresherDeps {
  sessionRegistry: SessionRegistry;
  /** Told each session this refresher just stamped `resumable` from live state, with the process that proof was read
   *  from, so a resume left unproven at launch can be settled for that launch (RestoreOrchestrator.settleUnprovenResume). */
  onResumeProven?: (sessionId: string, process: ProvenProcess) => void;
  /** Whether a session has an unproven launch a proof could settle (RestoreOrchestrator.unprovenResumePending). Only
   *  then does the refresher take the fresh reads a settle needs, so a routine tick stays one census. */
  resumeProofWanted?: (sessionId: string) => boolean;
  /** A seat's own runtime home from its member or rig `env:`, when it declares one. */
  seatHome?: (nodeId: string, runtime: HomeRuntime) => string | undefined;
  tmuxAdapter: TmuxAdapter;
  listProcesses?: () => ResumeProcess[] | Promise<ResumeProcess[]>;
  readCodexThreadIdByPid?: (pid: number, identity?: string, report?: CodexCaptureReporter, home?: string) => Promise<string | undefined> | string | undefined;
  /** `configDir` is the seat's own Claude config dir, passed only when it declares one. */
  probeClaudeResume?: (sessionName: string, resumeToken: string, cwd?: string | null, configDir?: string, claudeMcp?: ClaudeMcp) => Promise<"resumable" | "not_resumable" | "inconclusive">;
  resolveHomeDirByPid?: ResolveHomeDirByPid;
  sleep?: (ms: number) => Promise<void>;
  homeDir?: string;
  codexHome?: string;
  log?: (line: string) => void;
  // OPR.0.4.3.20 FR-4 — the Claude status-line sidecar reader, for null-fill of a
  // Claude session's resume token from live state during snapshot refresh.
  // Optional + structurally typed (older wirings/tests omit it → Claude null-fill
  // is a silent no-op, Codex behavior unchanged).
  contextUsageStore?: {
    readSidecar(sessionName: string): { ok: true; data: { session_id?: string; sampled_at?: string } } | { ok: false; reason: string };
  };
  /** #421 — start time of the pane's current Claude process; a sidecar sampled earlier is not used. */
  claudeProcessStartedAt?: ResumeTokenCaptureDeps["claudeProcessStartedAt"];
  /** One fresh identity lister per seat, shared only within a snapshot refresh. */
  claudeStartedAtForPass?: (pass: ObservationPass) => NonNullable<ResumeTokenCaptureDeps["claudeProcessStartedAt"]>;
  /** Provider root used by the daemon's Claude launches; no scan of other homes. */
  claudeConfigDir?: string;
  listClaudeProcesses?: NativeProcessLister;
}

export class ResumeMetadataRefresher {
  private readonly stopped = new AbortController();
  private readonly captures = new Map<string, { sessionId: string; reasons: Set<string> }>();
  private readonly log: (line: string) => void;
  private sessionRegistry: SessionRegistry;
  private tmuxAdapter: TmuxAdapter;
  private listProcesses: () => ResumeProcess[] | Promise<ResumeProcess[]>;
  private readCodexThreadIdByPid: (pid: number, identity?: string, report?: CodexCaptureReporter, home?: string) => Promise<string | undefined> | string | undefined;
  private probeClaudeResume: (sessionName: string, resumeToken: string, cwd?: string | null, configDir?: string, claudeMcp?: ClaudeMcp) => Promise<"resumable" | "not_resumable" | "inconclusive">;
  private resolveHomeDirByPid: ResolveHomeDirByPid;
  private sleep: (ms: number) => Promise<void>;
  private homeDir: string;
  private contextUsageStore: ResumeMetadataRefresherDeps["contextUsageStore"] | null;
  private claudeProcessStartedAt: ResumeMetadataRefresherDeps["claudeProcessStartedAt"] | null;
  private claudeStartedAtForPass: ResumeMetadataRefresherDeps["claudeStartedAtForPass"];
  private claudeConfigDir: string;
  private seatHome?: (nodeId: string, runtime: HomeRuntime) => string | undefined;
  private listClaudeProcesses: NativeProcessLister | undefined;

  private readonly onResumeProven?: (sessionId: string, process: ProvenProcess) => void;
  private readonly resumeProofWanted?: (sessionId: string) => boolean;
  private readonly freshProcesses: () => Promise<Array<{ pid: number; ppid: number; command: string; startedAt?: string }>>;

  /** A settle is wired and this session has an unproven launch waiting for it. */
  private wantsProof(sessionId: string): boolean {
    try { return !!this.onResumeProven && (this.resumeProofWanted?.(sessionId) ?? true); } catch { return false; }
  }

  /** A proof whose process start time wasn't read settles nothing (unknown never clears). A failure to settle is never
   *  the refresher's; the stamp stands. */
  private resumeProven(sessionId: string, process: Partial<ProvenProcess> | undefined, token: string): void {
    if (!process?.startedAt) return;
    try { this.onResumeProven?.(sessionId, { ...(process.pid !== undefined ? { pid: process.pid } : {}), startedAt: process.startedAt,
      ...(process.shellStartedAt ? { shellStartedAt: process.shellStartedAt } : {}), token }); }
    catch { /* settled later, or by hand */ }
  }

  /** The Codex process a thread was read from is still the pane's after the awaited read: the same pane process, and
   *  under it the same Codex pid with the same start time. It reads a census that begins now, never the tick's shared table
   *  (which may be the very snapshot it checks) nor a read already in flight. Anything unread is no. */
  private async sameCodexProcess(sessionTarget: string, seen: CodexProofSeen): Promise<boolean> {
    try {
      if (!seen.panePid || !seen.pid || !seen.startedAt || !this.tmuxAdapter.getPanePid) return false;
      if (await this.tmuxAdapter.getPanePid(sessionTarget) !== seen.panePid) return false;
      const rows = await this.freshProcesses();
      const row = rows.find((r) => r.pid === seen.pid) as { startedAt?: string } | undefined;
      const shell = rows.find((r) => r.pid === seen.panePid) as { startedAt?: string } | undefined;
      if (seen.shellStartedAt && shell?.startedAt !== seen.shellStartedAt) return false;
      return row?.startedAt === seen.startedAt && findCodexDescendantPids(rows, seen.panePid).includes(seen.pid);
    } catch { return false; }
  }


  constructor(deps: ResumeMetadataRefresherDeps) {
    this.onResumeProven = deps.onResumeProven;
    this.resumeProofWanted = deps.resumeProofWanted;
    this.sessionRegistry = deps.sessionRegistry;
    this.log = deps.log ?? console.log;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.listProcesses = deps.listProcesses ?? defaultListProcesses;
    // A proof's recheck reads a census that begins now (readProcessTableCensusNow): a shared read already in flight
    // may have listed the pane's processes before a replacement started.
    const injected = deps.listProcesses;
    this.freshProcesses = injected ? async () => await injected() : () => defaultListProcessesStrict({ fresh: true });
    this.resolveHomeDirByPid = deps.resolveHomeDirByPid ?? defaultResolveHomeDirByPid;
    // OPR.0.5.3.10 (addendum): the default thread-id read goes default-home-first
    // with bounded PID-home caching — zero `ps eww` for the common case (298
    // resolve_home spans, mean 8.24s, in one live slow-span sample). An injected
    // readCodexThreadIdByPid (tests, adoption paths) is untouched.
    // One resolver per Codex home: a seat with its own CODEX_HOME logs its threads there.
    const resolvers = new Map<string, CodexThreadIdResolver>();
    const resolverFor = (home: string | undefined) => {
      const selected = home ?? deps.codexHome;
      let resolver = resolvers.get(selected ?? "");
      if (!resolver) {
        resolver = new CodexThreadIdResolver({ defaultHome: deps.homeDir ?? os.homedir(), codexHome: selected,
          resolveHomeDirByPid: this.resolveHomeDirByPid });
        resolvers.set(selected ?? "", resolver);
      }
      return resolver;
    };
    // S10 follow-on: identity is REQUIRED on resolve(); an identity-less read routes EXPLICITLY
    // through the named ungated escape hatch — never a silent fallback (r1 owed item 3).
    this.readCodexThreadIdByPid = deps.readCodexThreadIdByPid
      ?? ((pid, identity, report, home) => identity === undefined ? resolverFor(home).resolveUngatedLegacy(pid, report) : resolverFor(home).resolve(pid, identity, report));
    this.probeClaudeResume = deps.probeClaudeResume ?? ((sessionName, resumeToken, cwd, configDir, claudeMcp) => this.defaultProbeClaudeResume(sessionName, resumeToken, cwd, configDir, claudeMcp));
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.homeDir = deps.homeDir ?? os.homedir();
    this.contextUsageStore = deps.contextUsageStore ?? null;
    this.claudeProcessStartedAt = deps.claudeProcessStartedAt ?? null;
    this.claudeStartedAtForPass = deps.claudeStartedAtForPass;
    this.claudeConfigDir = deps.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? nodePath.join(this.homeDir, ".claude");
    this.seatHome = deps.seatHome;
    this.listClaudeProcesses = deps.listClaudeProcesses;
  }

  /**
   * Refresh the live per-seat resume ledger.
   *
   * OPR.0.4.3.20 FR-4 (rev1 fix) — `opts.fillNullOnly` is the **snapshot-refresh**
   * mode used by the RECURRING snapshot paths (periodic scheduler every ~5min +
   * manual route). It does exactly two things, both LIGHTWEIGHT (file reads only,
   * like FR-3's capture — Claude sidecar `readSidecar` + Codex `captureCodexThreadId`
   * over pid-logs), and NOTHING heavy:
   *   1. FILL-NULL ONLY — populate a null token from live state; NEVER clear an
   *      already-present token (rev1-r2). A present-but-not-currently-resumable
   *      Claude token SURVIVES the routine snapshot (stays in the ledger for FR-6 to
   *      surface as `stale/unverified — re-verify`) instead of being nulled before
   *      FR-6 exists. Invariant: **a snapshot refresh never clears a present token.**
   *   2. NO heavyweight resumability PROBE — it never runs `probeClaudeResume`
   *      (which spawns a real `claude --resume` tmux session per present Claude seat).
   *      Spawning N probe processes every periodic tick, forever, against live seats
   *      is unacceptable recurring blast radius (rev1-r1). Resumability VERIFICATION
   *      is FR-6's on-demand job, not a recurring-snapshot op.
   *
   * At shutdown (`fillNullOnly` falsy), first read Claude's live PID-keyed session
   * file: /clear changes its sessionId without changing the launch argv, and the
   * old conversation can still be resumable. If unavailable, retain the existing
   * probe behavior. Never clear a token or add a shutdown refusal.
   */
  async refresh(
    sessions: ResumeRefreshSession[],
    opts?: {
      fillNullOnly?: boolean;
      /** OPR.0.5.3.10 mini-req 2 — a CYCLE-SCOPED process lister (one census for
       *  the whole tick, all rigs and seats). Absent → the instance lister. */
      listProcesses?: () => Promise<ResumeProcess[]>;
    },
  ): Promise<void> {
    const fillNullOnly = opts?.fillNullOnly === true;
    const claudePass = fillNullOnly ? new ObservationPass() : undefined;
    const claudeStartedAt = claudePass && this.claudeStartedAtForPass
      ? this.claudeStartedAtForPass(claudePass) : this.claudeProcessStartedAt;
    // Snapshot-time discovery is SINGLE-ATTEMPT (mini-req 2): the 8-attempt
    // 250ms-sleep loop exists for the adoption boundary racing a booting codex;
    // on a recurring tick it multiplied `ps` spawns per seat, forever.
    const captureOpts = { attempts: fillNullOnly ? 1 : undefined, listProcesses: opts?.listProcesses };
    for (const session of sessions) {
      if (this.stopped.signal.aborted) return;
      const harness = communityHarnessOf(session.communityHarness, session.runtime);
      if (harness) {
        // #4551: a launcher that names its conversation only later wrote its record after the launch wait. Only this
        // session's own launch attempt is read, through the same checks, and only into an empty token.
        if (!session.resumeToken) await this.sessionRegistry.fillLateLaunchRecord(session.sessionId, harness);
        continue;
      }
      if (session.runtime === "codex") {
        const sessionCaptureOpts = { ...captureOpts, sessionId: session.sessionId, nodeId: session.nodeId };
        if (session.resumeToken) {
          // OPR.0.4.3.20 FR-6.1 — lightweight equal-value freshness RE-STAMP on the
          // periodic (fill-null) path so a present-and-still-valid token does not age
          // to a FALSE `stale — re-verify` after the FR-6 threshold. Re-derive via the
          // SAME pure-read helper FR-3 uses (getPanePid → pid-keyed logs; NO probe/spawn,
          // NO `claude --resume`, NO launch) and refresh freshness ONLY on an EXACT match.
          if (fillNullOnly) {
            const seen: CodexProofSeen = {};
            const derived = await this.captureCodexThreadId(session.sessionName, { ...sessionCaptureOpts, seen });
            if (derived && derived === session.resumeToken) {
              // Present + matching = genuine positive evidence; stamp freshness via the
              // FR-6 marker (never updateResumeToken → no token/provenance clobber).
              this.sessionRegistry.markResumeProbeResult(session.sessionId, "resumable");
              // Settled only for the process the thread was read from, if it's still the pane's after the read.
              if (this.wantsProof(session.sessionId) && await this.sameCodexProcess(session.sessionName, seen)) {
                this.resumeProven(session.sessionId, { pid: seen.pid, startedAt: seen.startedAt, shellStartedAt: seen.shellStartedAt }, derived);
              }
            }
            // DIFFERENT / ABSENT (rolled or underivable) → no-op: no re-stamp, no clobber.
            // Left honest for FR-6 (stale — re-verify) + FR-7 restore-time rollback.
          }
          continue;
        }

        const threadId = await this.captureCodexThreadId(session.sessionName, sessionCaptureOpts);
        // A fork's pending id: only its own new conversation may fill it, never one an earlier
        // row (its parent or predecessor) holds; that stays honestly pending.
        if (threadId && !this.sessionRegistry.isForkClaimingHeldToken(session.sessionId, "codex_id", threadId)) {
          this.sessionRegistry.updateResumeToken(session.sessionId, "codex_id", threadId, "scrape");
        }
        continue;
      }

      if (session.runtime === "claude-code") {
        if (!fillNullOnly) {
          const seen: { pid?: number; startedAt?: string; shellStartedAt?: string } = {};
          const current = await this.captureClaudeSessionId(session.sessionName, { ...session, ...(this.wantsProof(session.sessionId) ? { seen } : {}) });
          if (current && this.sessionRegistry.resumeTokenMatches(session.sessionId, "claude_id", current)) {
            this.sessionRegistry.markResumeProbeResult(session.sessionId, "resumable");
            // The process the session id was read from, with its pid.
            if (this.wantsProof(session.sessionId)) this.resumeProven(session.sessionId, seen, current);
            continue;
          }
          if (current && this.sessionRegistry.updateResumeToken(session.sessionId, "claude_id", current, "scrape")) {
            continue;
          }
        }
        if (!session.resumeToken) {
          // OPR.0.4.3.20 FR-4 — null-fill from the Claude status-line sidecar
          // (best-effort; missing/parse-error/empty leaves null, never throws).
          // `scrape` provenance (rank 0) fills a null slot and never clobbers a
          // higher-trust adoption/hook/operator token (the FR-3 rank guard).
          const sidecar = this.contextUsageStore?.readSidecar(session.sessionName);
          if (fillNullOnly && sidecar && !sidecar.ok && sidecar.reason === "missing_sidecar") {
            const token = await this.captureClaudeSessionId(session.sessionName, { ...session,
              listProcesses: claudePass?.lister(this.listClaudeProcesses ?? listNativeProcessesOrThrow, this.listClaudeProcesses ?? listNativeProcesses) });
            if (token) this.sessionRegistry.updateResumeToken(session.sessionId, "claude_id", token, "scrape");
          } else if (sidecar?.ok) {
            const token = sidecar.data.session_id;
            if (typeof token === "string" && token.trim().length > 0
              && !(await isClaudeSidecarFromEarlierProcess(sidecar.data.sampled_at, session.sessionName, claudeStartedAt))) {
              this.sessionRegistry.updateResumeToken(session.sessionId, "claude_id", token.trim(), "scrape");
            }
          }
          continue;
        }
        // Present token.
        // OPR.0.4.3.20 FR-4 (rev1 fix) — in snapshot-refresh (fill-null-only) mode,
        // return BEFORE the probe: never spawn the heavyweight `claude --resume`
        // probe on the recurring snapshot path (rev1-r1), and never clear a present
        // token (rev1-r2). A present-but-not-resumable token stays in the ledger for
        // FR-6 to surface as `stale/unverified — re-verify`. Only the legacy/teardown
        // default path probes and records freshness without clearing the token.
        if (fillNullOnly) {
          // OPR.0.4.3.20 FR-6.1 — equal-value freshness RE-STAMP on the periodic path
          // (NO probe; never spawns `claude --resume`). Re-derive via the pure-read
          // status-line sidecar and refresh freshness ONLY on an EXACT match to the
          // stored token. Different / absent / parse-error / unreadable → no-op: no
          // re-stamp and no token clobber (left honest for FR-6 + FR-7). An equal token in a sample
          // taken before the pane's current Claude process started is not evidence for it (#421).
          const sidecar = this.contextUsageStore?.readSidecar(session.sessionName);
          if (sidecar?.ok) {
            const derived = sidecar.data.session_id;
            if (typeof derived === "string" && derived.trim().length > 0 && derived.trim() === session.resumeToken
              && !(await isClaudeSidecarFromEarlierProcess(sidecar.data.sampled_at, session.sessionName, claudeStartedAt))) {
              this.sessionRegistry.markResumeProbeResult(session.sessionId, "resumable");
              // A sample carries no process id, so a waiting launch is settled only by reading the pane's Claude process
              // and its session id (with its pid) afresh, and only when that reads the stored token.
              if (this.wantsProof(session.sessionId)) {
                const seen: { pid?: number; startedAt?: string; shellStartedAt?: string } = {};
                const proven = await this.captureClaudeSessionId(session.sessionName, { ...session, seen });
                if (proven && proven === session.resumeToken) this.resumeProven(session.sessionId, seen, proven);
              }
            }
          }
          continue;
        }
        // A seat with its own Claude config dir keeps its conversations there, so the probe looks there.
        const seatHome = session.nodeId ? this.seatHome?.(session.nodeId, "claude-code") : undefined;
        let claudeMcp: ClaudeMcp | undefined;
        try {
          claudeMcp = session.nodeId ? readSeatClaudeMcp(this.sessionRegistry.db, session.nodeId) : undefined;
        } catch {
          // A probe must not restore normal MCP loading when the saved choice is unreadable.
          // Keep the token and let shutdown proceed, just as an inconclusive probe does.
          this.sessionRegistry.markResumeProbeResult(session.sessionId, "inconclusive");
          this.log(`[resume-metadata] skipped Claude probe for ${session.sessionName}: saved claude_mcp could not be read`);
          continue;
        }
        const probe = await (claudeMcp
          ? this.probeClaudeResume(session.sessionName, session.resumeToken, session.cwd ?? null, seatHome, claudeMcp)
          : seatHome
          ? this.probeClaudeResume(session.sessionName, session.resumeToken, session.cwd ?? null, seatHome)
          : this.probeClaudeResume(session.sessionName, session.resumeToken, session.cwd ?? null));
        // OPR.0.4.3.20 FR-6 §2.1b — record the probe result WITHOUT clearing:
        // `not_resumable`/`inconclusive` marks the present token stale (the plan
        // surfaces it as `stale — re-verify`), `resumable` stamps freshness. The
        // token stays put — a rolled-but-present token is no longer silently
        // nulled; FR-7's rollback catches an actually-unresumable token at restore.
        this.sessionRegistry.markResumeProbeResult(session.sessionId, probe);
      }
    }
  }

  /** Read the stable foreground Claude process's own PID file, in its selected config home.
   * A native title or launch argument cannot identify the current conversation. Missing/ambiguous evidence stays absent. */
  async captureClaudeSessionId(sessionName: string, opts?: { nodeId?: string; cwd?: string | null; listProcesses?: NativeProcessLister;
    /** Filled with the pid and start time of the Claude process the returned session id was read from, and the start
     *  time of the pane's own process (its shell) it runs under, from a census that begins now. */
    seen?: { pid?: number; startedAt?: string; shellStartedAt?: string } }): Promise<string | undefined> {
    try {
      const nodeId = opts?.nodeId ?? this.sessionRegistry.findResumeContextByName(sessionName)?.nodeId;
      let target = nodeId ? this.sessionRegistry.getBindingForNode(nodeId)?.tmuxPane : undefined;
      if (target && !(await this.tmuxAdapter.listPanes(sessionName, true)).some(pane => pane.id === target)) return undefined;
      if (!target) {
        const pane = await observeSolePane({ listPanes: name => this.tmuxAdapter.listPanes(name, true) }, sessionName);
        if (!pane.ok) return undefined;
        target = pane.pane;
      }
      // A proof's observations (`seen`) read a census that begins now, not a shared read already in flight; routine metadata
      // reads keep the shared reader.
      const listProcesses: NativeProcessLister | undefined = opts?.listProcesses ?? this.listClaudeProcesses
        ?? (opts?.seen ? () => listNativeProcessesOrThrow({ fresh: true }) : undefined);
      const input = { target, tmux: this.tmuxAdapter, listProcesses };
      const first = await observeClaudePaneRuntime(input);
      if (!first) return undefined;
      const seatHome = nodeId ? this.seatHome?.(nodeId, "claude-code") : undefined;
      const configDir = nodePath.resolve(opts?.cwd ?? process.cwd(), seatHome ?? this.claudeConfigDir);
      const token = readClaudePidSessionId({ configDir, pid: first.process.pid, startedAt: first.process.startedAt });
      if (!token) return undefined;
      const final = await observeClaudePaneRuntime(input);
      if (!final || !mergeNativeProcessEvidence(nativeProcessEvidence(first), nativeProcessEvidence(final))) return undefined;
      // A pane moved to another session mid-capture shows that session's process, so membership is read again last.
      if (!(await this.tmuxAdapter.listPanes(sessionName, true)).some(pane => pane.id === target)) return undefined;
      if (opts?.seen) {
        // The proof's process and its pane shell come from the same two verified observations: the shell is the pane-root
        // row of the very chain both compared, so no later read can pair one process's proof with another's shell.
        Object.assign(opts.seen, { pid: final.process.pid, ...(final.process.startedAt ? { startedAt: final.process.startedAt } : {}),
          ...(final.paneStartedAt && first.paneStartedAt === final.paneStartedAt ? { shellStartedAt: final.paneStartedAt } : {}) });
      }
      return token;
    } catch { return undefined; }
  }

  /** Stop in-flight discovery before shutdown closes HTTP or the database. No wait on native probes. */
  stop(): void { this.stopped.abort(); }

  private captureState(sessionTarget: string, sessionId?: string) {
    const id = sessionId ?? this.sessionRegistry.findResumeContextByName?.(sessionTarget)?.sessionId ?? sessionTarget;
    let state = this.captures.get(sessionTarget);
    if (!state || state.sessionId !== id) {
      state = { sessionId: id, reasons: new Set<string>() };
      this.captures.set(sessionTarget, state);
    }
    return state;
  }

  /** Best-effort derive a Codex thread id from live pane state (getPanePid →
   *  codex descendant pids → pid-keyed logs sqlite). Async, returns undefined
   *  on timeout/absence. Public for reuse by adoption-boundary capture
   *  (OPR.0.4.3.20 FR-3) — no behavior change to the teardown-path scrape. */
  async captureCodexThreadId(
    sessionTarget: string,
    opts?: {
      attempts?: number;
      sessionId?: string;
      /** The seat, so its own CODEX_HOME is searched when it declares one. */
      nodeId?: string;
      listProcesses?: () => Promise<ResumeProcess[]>;
      /** Filled with the pane process, Codex pid and start time the returned thread was read from. */
      seen?: CodexProofSeen;
    },
  ): Promise<string | undefined> {
    const seatHome = opts?.nodeId ? this.seatHome?.(opts.nodeId, "codex") : undefined;
    if (this.stopped.signal.aborted) return undefined;
    const state = this.captureState(sessionTarget, opts?.sessionId);
    const report = (reason: string, count?: number) => {
      if (state.reasons.has(reason)) return;
      state.reasons.add(reason);
      // Native tokens and exception text are credential-class; never log either.
      try { this.log(`[resume-capture] ${sessionTarget}: ${reason}${count === undefined ? "" : ` count=${count}`}`); } catch { /* Diagnostic sinks must not affect capture. */ }
    };
    const ctrl = new AbortController();
    const cancel = () => ctrl.abort();
    this.stopped.signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 2000); timer.unref();
    let reason = "no_log_row";
    let count: number | undefined;
    const discover = async (): Promise<string | undefined> => {
      if (!this.tmuxAdapter.getPanePid) { reason = "no_pane_pid"; return undefined; }
      const attempts = Math.max(1, opts?.attempts ?? 8);
      for (let attempt = 0; attempt < attempts && !ctrl.signal.aborted; attempt++) {
        const shellPid = await this.tmuxAdapter.getPanePid(sessionTarget);
        if (ctrl.signal.aborted) return undefined;
        reason = "no_pane_pid"; count = undefined;
        if (shellPid) {
          const rows = await (opts?.listProcesses ?? this.listProcesses)();
          if (ctrl.signal.aborted) return undefined;
          const codexPids = findCodexDescendantPids(rows, shellPid);
          reason = "no_codex_descendant";
          for (const codexPid of codexPids) {
            const identity = rows.find((r) => r.pid === codexPid)?.startedAt;
            reason = "no_log_row"; count = undefined;
            const threadId = await this.readCodexThreadIdByPid(codexPid, identity, diagnostic => {
              reason = diagnostic.reason; count = diagnostic.count;
            }, seatHome);
            if (ctrl.signal.aborted) return undefined;
            if (threadId) {
              const shellStart = (rows.find((r) => r.pid === shellPid) as { startedAt?: string } | undefined)?.startedAt;
              if (opts?.seen) Object.assign(opts.seen, { panePid: shellPid, pid: codexPid, ...(identity ? { startedAt: identity } : {}),
                ...(shellStart ? { shellStartedAt: shellStart } : {}) });
              return threadId;
            }
          }
        }
        report(reason, count);
        if (attempt < attempts - 1) await this.sleep(250);
      }
      return undefined;
    };
    let onAbort!: () => void;
    const cancelled = new Promise<undefined>(resolve => {
      onAbort = () => resolve(undefined);
      ctrl.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const token = await Promise.race([discover(), cancelled]);
      if (this.stopped.signal.aborted) { report("shutdown"); return undefined; }
      if (token) { report("captured"); return token; }
      report(ctrl.signal.aborted ? "probe_timeout" : reason, ctrl.signal.aborted ? undefined : count);
      return undefined;
    } catch (error) {
      if (this.stopped.signal.aborted) return undefined;
      // Report the redacted reason once, then let the failure reach the caller as it always did
      // (teardown records "Resume metadata refresh failed"; adoption swallows it).
      report("process_unreadable");
      throw error;
    } finally {
      clearTimeout(timer);
      ctrl.signal.removeEventListener("abort", onAbort);
      this.stopped.signal.removeEventListener("abort", cancel);
    }
  }

  private async defaultProbeClaudeResume(
    sessionName: string,
    resumeToken: string,
    cwd?: string | null,
    configDir?: string,
    claudeMcp?: ClaudeMcp,
  ): Promise<"resumable" | "not_resumable" | "inconclusive"> {
    const resume = buildNativeResumeCommand("claude-code", resumeToken, sessionName, undefined, undefined, claudeMcp);
    if (!resume) {
      return "not_resumable";
    }
    // A leading assignment, as the classic launch uses, so an rc alias or function for `claude` still resolves.
    const command = configDir ? `CLAUDE_CONFIG_DIR=${shellQuote(configDir)} ${resume}` : resume;

    const probeSession = `rigged-refresh-${sanitizeTmuxName(sessionName)}-${Date.now().toString(36)}`;
    const create = this.tmuxAdapter.deliveryGuard
      ? await this.tmuxAdapter.createProbeSession(probeSession, resolveProbeCwd(cwd, this.homeDir))
      : await this.tmuxAdapter.createSession(probeSession, resolveProbeCwd(cwd, this.homeDir));
    if (!create.ok) {
      return "inconclusive";
    }

    try {
      const shellReady = await this.waitForProbeShellReady(probeSession);
      if (!shellReady) {
        return "inconclusive";
      }

      const send = await this.tmuxAdapter.sendText(probeSession, command);
      if (!send.ok) {
        return "inconclusive";
      }
      const enter = await this.tmuxAdapter.sendKeys(probeSession, ["Enter"]);
      if (!enter.ok) {
        return "inconclusive";
      }

      const attempts = 24;
      for (let attempt = 0; attempt < attempts; attempt++) {
        const paneCommand = await this.tmuxAdapter.getPaneCommand(probeSession);
        const paneContent = (await this.tmuxAdapter.capturePaneContent(probeSession, 80)) ?? "";
        const result = assessNativeResumeProbe({
          runtime: "claude-code",
          paneCommand,
          paneContent,
        });

        if (result.status === "resumed") {
          return "resumable";
        }
        if (result.status === "failed") {
          return "not_resumable";
        }

        if (attempt < attempts - 1) {
          await this.sleep(250);
        }
      }

      return "inconclusive";
    } finally {
      await this.tmuxAdapter.killSession(probeSession);
    }
  }

  private async waitForProbeShellReady(sessionName: string): Promise<boolean> {
    const attempts = 16;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const paneCommand = await this.tmuxAdapter.getPaneCommand(sessionName);
      const paneContent = (await this.tmuxAdapter.capturePaneContent(sessionName, 20)) ?? "";
      if (isProbeShellReady({ paneCommand, paneContent })) {
        return true;
      }
      if (attempt < attempts - 1) {
        await this.sleep(250);
      }
    }

    return false;
  }
}

// Exported for unit test (B12-T): the REAL async sampling path — the anti-vacuity test drives
// this default directly (every other suite injects sync stubs) and asserts the non-blocking
// property that the pre-B12 sync implementation violated.
export async function defaultListProcesses(): Promise<ResumeProcess[]> {
  try {
    return await defaultListProcessesStrict();
  } catch {
    return [];
  }
}

/** OPR.0.5.3.10 r2-B2 — the STRICT production lister: a failed `ps` spawn
 *  REJECTS instead of degrading to []. This is the census's default —
 *  through the lenient variant above, an enumeration failure became a CACHED
 *  empty SUCCESS for the whole freshness window (r2's discriminator: 0 rows
 *  cached while 520 were live). The lenient variant keeps its contract for
 *  the direct per-call consumers that want best-effort. */
export async function defaultListProcessesStrict(opts?: { fresh?: boolean }): Promise<Array<{ pid: number; ppid: number; command: string; startedAt: string }>> {
  // startedAt = the process START TIME — the identity half of pid+start-time
  // (r1's pid-reuse remedy): a reused pid changes it, so a consumer
  // holding last cycle's identity can invalidate without any extra spawn.
  const rows = await runAsyncSite("resume_metadata.list_processes",
    opts?.fresh ? () => readProcessTableCensusNow().then((census) => census.rows) : readProcessTable);
  return rows.map(({ pid, ppid, startedAt, command }) => ({ pid, ppid, startedAt, command }));
}

function findCodexDescendantPids(
  processes: ResumeProcess[],
  parentPid: number
): number[] {
  const childrenByParent = new Map<number, ResumeProcess[]>();
  for (const proc of processes) {
    const siblings = childrenByParent.get(proc.ppid) ?? [];
    siblings.push(proc);
    childrenByParent.set(proc.ppid, siblings);
  }

  const matches: number[] = [];
  const seen = new Set([parentPid]);
  const root = processes.find(row => row.pid === parentPid);
  const stack = [root ?? { pid: parentPid, command: "", startedAt: undefined }];
  // Visit siblings right to left, then reverse for child-first lookup in census order.
  while (stack.length > 0) {
    const parent = stack.pop()!;
    if (parent.pid !== parentPid && commandLooksLikeCodex(parent.command)) matches.push(parent.pid);
    for (const child of childrenByParent.get(parent.pid) ?? []) {
      if (seen.has(child.pid) || ((child.platform ?? process.platform) === "win32"
        && Date.parse(parent.startedAt ?? "") > Date.parse(child.startedAt ?? ""))) continue;
      seen.add(child.pid);
      stack.push(child);
    }
  }
  return matches.reverse();
}

function readCodexThreadIdFromLogs(
  pid: number,
  resolvedHome: string | undefined,
  homeDir: string
): string | undefined {
  return readCodexThreadIdFromCandidateHomes(pid, [resolvedHome, homeDir, os.homedir()]);
}

function commandLooksLikeCodex(command: string): boolean {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  return tokens.some((token) => {
    const unquoted = token.replace(/^['"]|['"]$/g, "");
    const base = nodePath.basename(unquoted);
    return base === "codex";
  });
}

function sanitizeTmuxName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

function resolveProbeCwd(cwd: string | null | undefined, homeDir: string): string {
  if (!cwd || cwd === ".") {
    return process.cwd();
  }
  return cwd;
}

/** The conversation a Claude process holds now, from Claude's own `<configDir>/sessions/<pid>.json` (read only): its
 *  session id when the file is a regular file of at most 64 KiB written after the process started (a leftover for a
 *  reused PID is not evidence); else undefined. The name is a conversation title, not a seat identity. /clear rotates
 *  the id without replacing the process, so the launch argv can't tell it. Callers bracket it with equal process observations. */
export function readClaudePidSessionId(input: { configDir: string; pid: number; startedAt: string | null | undefined }): string | undefined {
  try {
    const started = Date.parse(input.startedAt ?? "");
    if (!Number.isFinite(started)) return undefined;
    const file = nodePath.join(input.configDir, "sessions", `${input.pid}.json`);
    const fd = fs.openSync(file, "r");
    let record: { sessionId?: unknown };
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 64 * 1024 || stat.mtimeMs < started) return undefined;
      record = JSON.parse(fs.readFileSync(fd, "utf8"));
    } finally { fs.closeSync(fd); }
    const valid = validateResumeToken("claude-code", record?.sessionId);
    return valid.ok ? valid.token : undefined;
  } catch { return undefined; }
}
