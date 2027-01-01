import type Database from "better-sqlite3";
import type { ClaudeCompactionEnforcer } from "./claude-compaction-enforcer.js";
import { compactionBasisPercentage, type ContextUsageStore } from "./context-usage-store.js";
import {
  isAttentionRequiredReadinessCode,
  type NodeBinding,
  type ReadinessOptions,
  type ReadinessResult,
} from "./runtime-adapter.js";
import type { UsageSamplesStore, ProviderWindowSampleInput } from "./usage-samples-store.js";
import type { ContextUsage } from "./types.js";
import { getLatestStartupFailedEvent, hasClaudeResumeIdentityWork, readPendingStartupContext } from "./startup-orchestrator.js";
import { claudeResumeRotation, SessionRegistry } from "./session-registry.js";
import { ObservationPass } from "./process-observation-pass.js";
import { contextSampleOwnership } from "./context-sample-ownership.js";

/** Default polling interval: 30 seconds. */
export const DEFAULT_POLL_INTERVAL_MS = 30_000;
/** Codex seats whose context reads run together in a poll (see startCodexBatch). */
export const CODEX_READ_BATCH = 4;
type CodexRead = { kind: "read"; sample: ContextUsage } | { kind: "skipped" } | { kind: "failed"; error: unknown };
const codexCanRead = (session: { runtime: string | null; resume_token: string | null }) => session.runtime === "codex" && !!session.resume_token;

interface EligibleSession {
  node_id: string;
  session_id: string;
  session_name: string;
  origin: string | null;
  created_at: string;
  runtime: string | null;
  resume_token: string | null;
  resume_provenance: string | null;
  resume_rotated_from: string | null;
  resume_rotated_process: string | null;
  resume_launch_process: string | null;
  cwd: string | null;
  startup_status: "pending" | "ready" | "attention_required" | "failed" | null;
  status: string;
  startup_completed_at: string | null;
  binding_id: string | null;
  binding_session: string | null;
  binding_pane: string | null;
  binding_window: string | null;
  binding_updated_at: string | null;
  generation_uuid: string | null;
  startup_event_seq: number | null;
}

interface ClaudeContextProvisioner {
  ensureContextCollector(binding: { nodeId?: string; cwd?: string | null; tmuxSession?: string | null }): void;
  checkReady?(binding: NodeBinding, options?: ReadinessOptions): Promise<ReadinessResult>;
}

interface RuntimeReadinessChecker {
  checkReady?(binding: NodeBinding, options?: ReadinessOptions): Promise<ReadinessResult>;
}

/**
 * Polls known managed runtime context sources and persists the latest
 * normalized telemetry. Scheduler-only: no queries, no response shaping,
 * no in-memory truth.
 *
 * Slice 27: optional `compactionEnforcer` participates in each polling
 * tick after persistence so policy-driven /compact triggers fire on the
 * same observation the operator sees in the UI. Without an enforcer
 * provided, polling behavior is unchanged.
 */
export class ContextMonitor {
  private db: Database.Database;
  private store: ContextUsageStore;
  private claudeContextProvisioner: ClaudeContextProvisioner | null;
  private compactionEnforcer: ClaudeCompactionEnforcer | null;
  private readinessCheckers: Record<string, RuntimeReadinessChecker | undefined>;
  private usageSamples: UsageSamplesStore | null = null;
  private providerWindowSampler: (() => ProviderWindowSampleInput[]) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private activePoll: Promise<void> | null = null;

  constructor(
    db: Database.Database,
    store: ContextUsageStore,
    claudeContextProvisioner?: ClaudeContextProvisioner,
    compactionEnforcer?: ClaudeCompactionEnforcer,
    readinessCheckers?: Record<string, RuntimeReadinessChecker | undefined>,
    usageSamples?: UsageSamplesStore,
    providerWindowSampler?: () => ProviderWindowSampleInput[],
    private readonly continueAfterSignIn?: (seat: string, expected: { sessionId: string; eventSeq: number }) => Promise<unknown>,
  ) {
    this.db = db;
    this.store = store;
    this.usageSamples = usageSamples ?? null;
    this.providerWindowSampler = providerWindowSampler ?? null;
    this.claudeContextProvisioner = claudeContextProvisioner ?? null;
    this.compactionEnforcer = compactionEnforcer ?? null;
    this.readinessCheckers = readinessCheckers ?? {};
    if (claudeContextProvisioner && !this.readinessCheckers["claude-code"]) {
      this.readinessCheckers["claude-code"] = claudeContextProvisioner;
    }
  }

  /** Discover active managed Claude sessions and poll their sidecar files. */
  async pollOnce(): Promise<void> {
    if (this.activePoll) return this.activePoll;
    const poll = this.runPoll();
    this.activePoll = poll;
    try {
      await poll;
    } finally {
      if (this.activePoll === poll) this.activePoll = null;
    }
  }

  private async runPoll(): Promise<void> {
    this.compactionEnforcer?.reconcilePreparations?.();
    const sessions = this.getEligibleSessions();
    // One pass per poll: the seats re-checked this poll share their process listings; the next poll starts fresh.
    const pass = new ObservationPass();
    const codexReads = new Map<EligibleSession, Promise<CodexRead>>();
    for (const [index, session] of sessions.entries()) {
      if (!this.isCurrentSession(session, true)) {
        // A read this seat's batch already began is waited for and its result dropped, so the next batch never runs
        // beside it and the poll never ends before it.
        await codexReads.get(session);
        continue;
      }
      if (codexCanRead(session) && !codexReads.has(session)) this.startCodexBatch(sessions, index, pass, codexReads);
      let observed: ContextUsage | null = null;
      let sampleAccepted = false;
      const canReadContextUsage = session.runtime !== "codex" || !!session.resume_token;
      if (canReadContextUsage) {
        try {
          const sample = await this.takeContextUsage(session, pass, codexReads);
          if (!this.isCurrentSession(session, true)) continue;
          observed = this.store.persist(session.node_id, sample);
          sampleAccepted = observed === sample;
          // 51-08 A1: the over-time twin — advance-only append on the SAME tick
          // (PM decision 1: piggyback, no parallel sampler). Known samples only:
          // unknown is a query-side judgment, never a stored zero (Option-A bar
          // + BR-2 absent-never-zero).
          if (sampleAccepted && this.usageSamples && observed.availability === "known") {
            try {
              this.usageSamples.appendContextSample(
                {
                  nodeId: session.node_id,
                  seatSession: session.session_name,
                  source: observed.source,
                  sampledAt: observed.sampledAt,
                  totalInputTokens: observed.totalInputTokens,
                  totalOutputTokens: observed.totalOutputTokens,
                  usedPercentage: observed.usedPercentage,
                  nativeSessionId: observed.sessionId,
                  clientCostEstimateUsd: observed.clientCostEstimateUsd ?? null,
                },
                new Date().toISOString(),
              );
            } catch { /* series write must never break polling */ }
          }
        } catch {
          observed = null;
          if (!this.isCurrentSession(session, true)) continue;
          // One bad session must not crash polling for others
          try {
            this.store.persist(session.node_id, this.store.unknownUsage("parse_error"));
          } catch { /* give up on this session */ }
        }
      }

      // Usage observation cannot establish that native OMP resumed the requested conversation.
      if (session.runtime !== "pi" && session.runtime !== "omp-tui") await this.normalizeStartupStatus(session, pass);
      await this.maybeAutoCompact(session, observed, sampleAccepted);
    }
    this.drainProviderWindowSamples();
  }

  /** 51-08 A1: drain the provider-window supplier once per tick, advance-only.
   *  Defensive parity with the enforcer seam: a supplier fault never breaks polling. */
  private drainProviderWindowSamples(): void {
    if (!this.usageSamples || !this.providerWindowSampler) return;
    try {
      const capturedAt = new Date().toISOString();
      for (const sample of this.providerWindowSampler()) {
        this.usageSamples.appendProviderWindowSample(sample, capturedAt);
      }
    } catch { /* series write must never break polling */ }
  }

  /**
   * Slice 27 — invoke the enforcer with the latest observation. The
   * enforcer owns policy + dedup + send; ContextMonitor only relays
   * data and absorbs enforcer errors so a trigger-path fault never
   * crashes telemetry polling.
   *
   * Only a fresh, known sample can start a preparation. A stale or unknown
   * sample can finish an already-armed complete map or drain a pending restore: the
   * seat may take no turn after /compact, and only a turn refreshes its
   * sample.
   */
  private async maybeAutoCompact(
    session: EligibleSession,
    usage: ContextUsage | null,
    sampleAccepted: boolean,
  ): Promise<void> {
    if (!this.compactionEnforcer) return;
    try {
      // A retained fallback is owned history, not this poll's observation. Any rejected writer leaves a prepared
      // map cancellation-only; an owed restore needs agreement between retained usage and the hook.
      const rejectedObservation = usage !== null && !sampleAccepted;
      // The enforcer compares Claude's compaction figure where there is one: it says how close Claude is to compacting.
      const percentage = !rejectedObservation && usage?.availability === "known" ? compactionBasisPercentage(usage) : null;
      if (usage && usage.fresh && percentage != null) {
        await this.compactionEnforcer.maybeAutoCompact({
          nodeId: session.node_id,
          sessionName: session.session_name,
          cwd: session.cwd,
          runtime: session.runtime,
          usedPercentage: percentage,
          sampledAt: usage.sampledAt,
          transcriptPath: usage.transcriptPath,
          sessionId: usage.sessionId,
          isObservationCurrent: phase => this.isCurrentSession(session, false, phase === "after_paste"),
        });
        return;
      }
      // Read the owned hook once. Without an accepted sample it can agree with the attempt or expose a conflict;
      // it cannot establish that a different conversation replaced it.
      const hookIdentity = { sessionName: session.session_name, sessionId: session.resume_token };
      const hookSessionId = contextSampleOwnership(this.db, session.node_id, hookIdentity, session.generation_uuid) === "current"
        ? session.resume_token : null;
      // The newest sample, however old: a held map whose context has since dropped, or whose conversation changed, never
      // compacts (#2682).
      const prepared = await this.compactionEnforcer.drainPendingPreparedCompact?.({
        nodeId: session.node_id, sessionName: session.session_name, cwd: session.cwd, runtime: session.runtime,
        lastUsedPercentage: percentage, sessionId: usage?.sessionId ?? null,
        ...(rejectedObservation ? { conversationChangeOnly: true } : {}),
        ...(!rejectedObservation && !usage?.sessionId ? { fallbackSessionId: hookSessionId } : {}),
        isObservationCurrent: phase => this.isCurrentSession(session, false, phase === "after_paste"),
      });
      if (prepared && (prepared.triggered || prepared.reason !== "no_pending_stage")) return;
      if (!this.compactionEnforcer.hasPendingPostCompactStage?.(session.session_name, { cwd: session.cwd, runtime: session.runtime })) return;
      // A rejected write cannot start /compact, but it must not strand this occupant's owed restore.
      // When usage is absent, the existing hook/resume record can still identify its conversation.
      // A matching hook belongs to this occupant, but may predate the retained sample. A disagreement on a rejected
      // poll proves no conversation order: keep the restore owed until an accepted sample establishes the identity.
      const restoreSessionId = rejectedObservation
        ? (hookSessionId === usage?.sessionId ? hookSessionId : null)
        : usage?.sessionId ?? null;
      await this.compactionEnforcer.drainPendingPostCompactStage({
        sessionName: session.session_name,
        cwd: session.cwd,
        runtime: session.runtime,
        transcriptPath: usage?.transcriptPath ?? null,
        sessionId: rejectedObservation ? null : restoreSessionId,
        // Retained usage plus a matching hook can deliver, but cannot clear an earlier unresolved conflict.
        ...(rejectedObservation
          ? { identityConflict: !restoreSessionId, fallbackSessionId: restoreSessionId }
          : !usage?.sessionId ? { fallbackSessionId: hookSessionId } : {}),
        isObservationCurrent: phase => this.isCurrentSession(session, false, phase === "after_paste"),
      });
    } catch {
      // Defensive: enforcer should not throw, but absorb here so the
      // polling loop continues to make progress for remaining sessions.
    }
  }

  /** Every field must match the observation, including this poll's own readiness writes.
   * Usage telemetry passes `ignoreReadiness`: readiness does not change how usage is
   * read, so an independent readiness change must not drop that tick's sample. After paste, a same-token
   * provenance promotion is metadata only; every identity, binding and lifecycle field must still match. */
  private isCurrentSession(session: EligibleSession, ignoreReadiness = false, afterPaste = false): boolean {
    const current = this.getEligibleSessions(session.node_id)[0];
    return current !== undefined && Object.entries(session).every(([key, value]) =>
      (ignoreReadiness && (key === "startup_status" || key === "startup_completed_at"))
      || (afterPaste && key === "resume_provenance")
      || current[key as keyof EligibleSession] === value);
  }

  /** Start polling at the given interval. Idempotent. */
  start(intervalMs: number = DEFAULT_POLL_INTERVAL_MS): void {
    if (this.timer) return; // Already running
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, intervalMs);
    // Unref so the timer doesn't keep the process alive
    if (this.timer && typeof this.timer === "object" && "unref" in this.timer) {
      (this.timer as NodeJS.Timeout).unref();
    }
  }

  /** Stop polling. Safe to call before start or multiple times. */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Query for managed runtime sessions with readable context sources. */
  private getEligibleSessions(nodeId?: string): EligibleSession[] {
    return this.db.prepare(`
      SELECT
        n.id as node_id,
        s.id as session_id,
        s.session_name,
        s.origin,
        s.created_at,
        n.runtime,
        s.resume_token,
        s.resume_provenance,
        s.resume_rotated_from,
        s.resume_rotated_process,
        s.resume_launch_process,
        n.cwd,
        s.startup_status,
        s.status,
        s.startup_completed_at,
        b.id AS binding_id,
        b.tmux_session AS binding_session,
        b.tmux_pane AS binding_pane,
        b.tmux_window AS binding_window,
        b.updated_at AS binding_updated_at,
        (SELECT generation_uuid FROM occupant_tenures t WHERE t.node_id = n.id
          ORDER BY generation_ordinal DESC LIMIT 1) AS generation_uuid,
        (SELECT MAX(seq) FROM events e WHERE e.node_id = n.id
          AND e.type IN ('node.startup_pending', 'node.startup_ready', 'node.startup_failed')) AS startup_event_seq
      FROM nodes n
      JOIN rigs r ON r.id = n.rig_id
      JOIN sessions s ON s.node_id = n.id
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE (
          (n.runtime = 'claude-code' AND s.status = 'running')
          OR (n.runtime IN ('pi', 'stub', 'omp-tui') AND s.status = 'running')
          OR (
            n.runtime = 'codex'
            AND (
              s.resume_token IS NOT NULL
              OR s.startup_status IN ('failed', 'attention_required')
            )
          )
        )
        AND (r.archived_at IS NULL OR s.status = 'running')
        AND COALESCE(b.attachment_type, 'tmux') = 'tmux'
        AND COALESCE(b.tmux_session, s.session_name) IS NOT NULL
        ${nodeId === undefined ? "" : "AND n.id = ?"}
    `).all(...(nodeId === undefined ? [] : [nodeId])) as EligibleSession[];
  }

  /** Starts this Codex seat's context read and those of the next Codex seats after it, up to CODEX_READ_BATCH, together.
   *  Each runs as a pass participant, so their post-read process checks share one listing begun after every one of
   *  their calls. Only the reads run ahead: persisting, readiness and compaction stay in the poll's order below. A
   *  batch starts only when the poll reaches its first seat, so no sample is read more than one batch ahead of use. */
  private startCodexBatch(sessions: EligibleSession[], index: number, pass: ObservationPass,
    reads: Map<EligibleSession, Promise<CodexRead>>): void {
    const batch = sessions.slice(index).filter(session => codexCanRead(session) && !reads.has(session)).slice(0, CODEX_READ_BATCH);
    for (const session of batch) {
      reads.set(session, pass.participate(async (): Promise<CodexRead> => {
        try {
          // The same check the poll makes before a read; a seat that changed is read again, inline, if it is current then.
          if (!this.isCurrentSession(session, true)) return { kind: "skipped" };
          return { kind: "read", sample: await this.readContextUsage(session, pass) };
        } catch (error) {
          return { kind: "failed", error };
        }
      }));
    }
  }

  private async takeContextUsage(session: EligibleSession, pass: ObservationPass, reads: Map<EligibleSession, Promise<CodexRead>>) {
    const read = reads.get(session);
    if (!read) return this.readContextUsage(session, pass);
    const result = await read;
    if (result.kind === "failed") throw result.error;
    return result.kind === "read" ? result.sample : this.readContextUsage(session, pass);
  }

  private readContextUsage(session: EligibleSession, pass: ObservationPass) {
    // A Pi seat's usage arrives as persisted entries its runner posts (no sidecar to poll), so the same tick
    // reads the store the runner already wrote — one sampler, not a second one.
    if (session.runtime === "pi") {
      return this.store.readPiUsageAndNormalize({ nodeId: session.node_id, seatSession: session.session_name, sessionStartedAt: session.created_at });
    }

    if (session.runtime === "codex") {
      return this.store.readObservedCodexAndNormalize({
        threadId: session.resume_token,
        sessionName: session.session_name,
      }, pass);
    }

    // Launched Claude seats receive the collector in launch settings. Only an adopted session needs its cwd updated.
    if (session.runtime === "claude-code" && session.origin === "claimed") {
      this.claudeContextProvisioner?.ensureContextCollector({
        nodeId: session.node_id,
        cwd: session.cwd ?? undefined,
        tmuxSession: session.session_name,
      });
    }
    return this.store.readAndNormalize(session.session_name);
  }

  private async normalizeStartupStatus(session: EligibleSession, pass: ObservationPass): Promise<void> {
    const checker = session.runtime ? this.readinessCheckers[session.runtime] : undefined;
    if (!checker?.checkReady) return;
    if (session.startup_status !== "failed" && session.startup_status !== "attention_required") return;

    // A poll snapshot is not a lease: lifecycle work can run before or during
    // the probe. The event sequence also distinguishes same-status retries.
    const isCurrent = () => this.isCurrentSession(session);
    try {
      if (!isCurrent()) return;
      // A Claude seat is checked with its real binding (pane, session, current occupant) and recorded conversation, so a
      // banner-less auto-mode screen can be proved when no launch record exists (#1477). Other runtimes keep the stand-in.
      const claude = session.runtime === "claude-code";
      const rotation = claude ? claudeResumeRotation(session) : null;
      const readiness = await checker.checkReady({
        id: claude && session.binding_id ? session.binding_id : `context-monitor:${session.session_id}`,
        nodeId: session.node_id,
        attachmentType: "tmux",
        tmuxSession: session.session_name,
        tmuxWindow: null,
        tmuxPane: claude ? session.binding_pane : null,
        cmuxWorkspace: null,
        cmuxSurface: null,
        updatedAt: "",
        cwd: session.cwd ?? "",
        ...(claude && session.generation_uuid ? { launchGeneration: session.generation_uuid } : {}),
      }, ...(claude ? [{ observationPass: pass, ...(session.resume_token ? { resumeToken: session.resume_token } : {}), ...(rotation ? { resumeRotation: rotation } : {}) }]
        : session.runtime === "codex" ? [{ observationPass: pass }] : []));
      const pending = readiness.ready && claude && isCurrent()
        ? readPendingStartupContext(this.db, session.node_id, session.session_id) : null;
      if (pending?.mode === "fresh" && pending.signinContinuation && this.continueAfterSignIn) {
        await this.continueAfterSignIn(session.session_name, { sessionId: session.session_id, eventSeq: pending.eventSeq });
        return; // Continuation owns its status. Never turn a failed/deferred delivery into ready here.
      }
      // Hold no database lock while observing the runtime. Revalidation and
      // the write share an immediate transaction, reserving the writer before the
      // snapshot read so WAL contention cannot fail a later read-to-write upgrade.
      this.db.transaction(() => {
        if (!isCurrent()) return;
        if (readiness.ready) {
          // A live prompt does not deliver saved context. Check after the await:
          // startup may have reached an attention gate while we were observing.
          if (readPendingStartupContext(this.db, session.node_id, session.session_id)
            || getLatestStartupFailedEvent(this.db, session.node_id, session.session_id)?.hasPendingWork === true) return;
          if (readiness.provedWithoutLaunch && this.requestedConversationDiffers(session)) return;
          const completedAt = new Date().toISOString();
          const updated = this.db.prepare(`
            UPDATE sessions
            SET startup_status = 'ready',
                startup_completed_at = ?
            WHERE id = ? AND startup_status IN ('failed', 'attention_required')
          `).run(completedAt, session.session_id);
          if (updated.changes > 0) {
            // Accept only the readiness changes written by this poll, not a later re-read.
            session.startup_status = "ready";
            session.startup_completed_at = completedAt;
          }
          return;
        }

        if (isAttentionRequiredReadinessCode(readiness.code)) {
          const updated = this.db.prepare(`
            UPDATE sessions
            SET startup_status = 'attention_required'
            WHERE id = ?
          `).run(session.session_id);
          if (updated.changes > 0) session.startup_status = "attention_required";
        }
      }).immediate();
    } catch {
      // Best-effort normalization only; telemetry polling still succeeds.
    }
  }

  /** For a promotion the no-launch process proof made (#1477), the conversation the failed start asked for, in addition
   *  to the recorded one. `node.startup_failed`'s `requestedResumeToken` is written by the daemon and survives a restart; the SessionStart hook rewrites only
   *  `sessions.resume_token`, so a record the hook moved to another conversation no longer matches the request. The
   *  same comparison the post-send reconcile makes (stored token, or a rotation that started from it). With no such
   *  event, or a null request (a fresh launch), or an event from before the fields existed, this holds nothing back,
   *  unlike the post-send reconcile's default: a seat the monitor promotes today stays promoted. */
  private requestedConversationDiffers(session: EligibleSession): boolean {
    const event = getLatestStartupFailedEvent(this.db, session.node_id, session.session_id);
    if (!event?.requestedResumeToken) return false;
    return hasClaudeResumeIdentityWork(new SessionRegistry(this.db), session.session_id, "claude-code",
      event.requestedResumeToken, event.requestedResumeType);
  }
}
