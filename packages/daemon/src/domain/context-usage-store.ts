import type { AgentActivityStore } from "./agent-activity-store.js";
import { settleClaudeCompactionAfter } from "./compaction-observations.js";
import { physicalSessionName, SessionRegistry } from "./session-registry.js";
import Database from "better-sqlite3";
import { join } from "node:path";
import os from "node:os";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync, unlinkSync } from "node:fs";
import { resolveCodexDbPaths } from "./codex-thread-id.js";
import { seatRuntimeHomeBySession, type CodexObservationHome } from "./seat-runtime-home.js";
import type { ContextSampleRejection, ContextUsage, ContextUnknownReason } from "./types.js";
import type { ObservationPass } from "./process-observation-pass.js";
import { hasPiUsageEntriesTable } from "./pi-usage-entries-store.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { contextSampleOwnership } from "./context-sample-ownership.js";
import {
  contextUsageDirectory,
  legacyContextUsageDirectory,
  telemetrySidecarPath,
} from "./telemetry-state-paths.js";

/** Freshness threshold: samples older than this are considered stale for compact displays. */
export const FRESHNESS_THRESHOLD_MS = 600_000; // 10 minutes per PM spec

export interface ContextUsageStoreOpts {
  stateDir: string;
  runnerObservations?: Pick<AgentActivityStore, "getRunnerObservation">;
  codexHomeDir?: string | null;
  /** Explicit CODEX_HOME. codexHomeDir above is the legacy OS-home input. */
  codexHome?: string;
  /** The running process's observed Codex home, separately from its next-launch selection. */
  resolveCodexObservationHome?: (sessionName: string, pass?: ObservationPass) => Promise<CodexObservationHome>;
  /** Legacy option retained for callers; ownership no longer follows timestamps. */
  resolveOccupantBootAt?: (nodeId: string) => string | null;
  /** Resolve the current writer generation; defaults to the session registry. */
  resolveOccupantGeneration?: (nodeId: string) => string | null;
}

interface SidecarRaw {
  context_window?: {
    context_window_size?: number;
    used_percentage?: number;
    remaining_percentage?: number;
    total_input_tokens?: number;
    total_output_tokens?: number;
    current_usage?: unknown;
  };
  /** The Claude Code version the status line reported; absent on samples from older collectors. */
  claude_version?: string | null;
  configured_budget_tokens?: number | null;
  session_id?: string;
  session_name?: string;
  /** Managed seat generation inherited by the status-line collector. Lets consumers distinguish
   *  a canonical occupant from a retained predecessor whose launch-time --name aliases the seat. */
  occupant_generation?: string;
  transcript_path?: string;
  /** Claude's statusline `cost.total_cost_usd`: a cumulative client-side estimate for the native session. */
  cost?: { total_cost_usd?: number | null } | null;
  sampled_at?: string;
  /** Who wrote the sample, when it isn't Claude's status line: OMP's seat extension writes "omp_extension". */
  source?: string;
}

interface ContextUsageRow {
  node_id: string;
  session_id: string | null;
  session_name: string | null;
  availability: string;
  reason: string | null;
  source: string | null;
  used_percentage: number | null;
  remaining_percentage: number | null;
  context_window_size: number | null;
  total_input_tokens: number | null;
  total_output_tokens: number | null;
  current_usage: string | null;
  configured_budget_tokens: number | null;
  compaction_used_percentage: number | null;
  transcript_path: string | null;
  sampled_at: string | null;
  occupant_generation?: string | null;
  updated_at: string;
}

interface CodexThreadRow {
  id: string;
  rollout_path: string;
}

interface CodexTokenUsageRaw {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

interface CodexTokenCountEvent {
  timestamp?: string;
  payload?: {
    type?: string;
    rate_limits?: unknown;
    info?: {
      last_token_usage?: CodexTokenUsageRaw;
      model_context_window?: number;
    };
  };
}

/** Minimum interval between sweeps of idle Codex state readers. */
const CODEX_STATE_PATHS_TTL_MS = 5_000;
/** A kept connection nobody has read for this long is closed by a later thread lookup, even when its selected home
 *  has no database left. The sweep runs at most once per CODEX_STATE_PATHS_TTL_MS. With no later lookup, unused
 *  connections stay open until the process exits. Running seats retain readers; stopped-seat observations use
 *  short-lived reads and release the seat's earlier claims. */
const CODEX_STATE_READER_IDLE_MS = 120_000;
interface CodexStateReader {
  dev: number;
  ino: number;
  db: Database.Database;
  select: Database.Statement;
  used: number;
  sessions: Set<string>;
}
type CodexReaderUse = { kind: "cached"; session?: string } | { kind: "short-lived" };

export class ContextUsageStore {
  readonly db: Database.Database;
  private stateDir: string;
  private codexHomeDir: string | null;
  private codexHome?: string;
  private readonly resolveCodexObservationHome?: ContextUsageStoreOpts["resolveCodexObservationHome"];

  private readonly runnerObservations?: Pick<AgentActivityStore, "getRunnerObservation">;
  private readonly resolveOccupantGeneration?: (nodeId: string) => string | null;
  /** Readonly connections to Codex state databases, kept across reads. The context monitor looks up every Codex
   *  seat's thread on every poll; opening a database costs far more than the lookup, and a readonly open of a WAL
   *  database no other process holds rebuilds its index. A connection is reused only while its path names the same file. */
  private readonly codexStateReaders = new Map<string, CodexStateReader>();
  /** Each seat's newest refused sample, from the poll that refused it until one is accepted. It's re-derived on every
   *  poll from the sample the seat's collector last wrote, so it is kept in memory beside the stored reading, which
   *  a refused sample never replaces. */
  private readonly rejectedSamples = new Map<string, ContextSampleRejection>();
  /** When idle kept connections were last looked for (at most once per CODEX_STATE_PATHS_TTL_MS). */
  private codexStateSweptAt = 0;
  constructor(db: Database.Database, opts: ContextUsageStoreOpts) {
    this.db = db;
    this.runnerObservations = opts.runnerObservations;
    this.stateDir = opts.stateDir;
    this.codexHomeDir = opts.codexHomeDir ?? safeHomeDir();
    this.codexHome = opts.codexHome;
    this.resolveCodexObservationHome = opts.resolveCodexObservationHome;
    this.resolveOccupantGeneration = opts.resolveOccupantGeneration;
  }

  private currentGeneration(nodeId: string): string | null {
    try {
      return this.resolveOccupantGeneration
        ? this.resolveOccupantGeneration(nodeId) ?? null
        : new SessionRegistry(this.db).currentOccupantTenure(nodeId)?.generationUuid ?? null;
    } catch { return null; }
  }

  /** The reading, with the seat's newest refused sample beside it while the newest poll refused one. */
  private withRejection(nodeId: string, usage: ContextUsage): ContextUsage {
    const rejectedSample = this.rejectedSamples.get(nodeId);
    return rejectedSample && rejectedSample.currentGeneration === this.currentGeneration(nodeId) ? { ...usage, rejectedSample } : usage;
  }

  private ownershipReason(nodeId: string, identity: { sessionId?: string | null; sessionName?: string | null; occupantGeneration?: string | null }): ContextUnknownReason | null {
    const owner = contextSampleOwnership(this.db, nodeId, identity, undefined, this.resolveOccupantGeneration);
    return owner === "current" ? null : owner === "foreign_generation" ? "stale_generation"
      : owner === "foreign_session" ? "session_mismatch" : "ownership_unknown";
  }

  /** Get the sidecar file path for a session. */
  getSidecarPath(sessionName: string): string {
    return telemetrySidecarPath(contextUsageDirectory(this.stateDir), sessionName);
  }

  /**
   * GHOST-STAGE (e) Class-A 2a: remove a retiring occupant's name-keyed context sidecar so a
   * same-name successor does not read the predecessor's frozen telemetry sample (the "gen-1 88%
   * resurfaced as a live threshold flag" specimen). Safe by TIMING — the cutover seam
   * (OccupantInvalidator) calls this inside SeatHandoverService.commit(), BEFORE the successor
   * writes its own sidecar. Missing file = no-op; best-effort (a leftover is caught downstream by
   * the freshness gate). NOTE: this is the DISK sidecar (name-keyed); the context_usage DB table is
   * node_id-keyed + already session_mismatch-gated, so it needs no invalidation here.
   * #3044 C3: a recovery adopts a successor that has already run under the same name, so its own sample may be the
   * file. `keepGeneration` names that successor's generation: a sidecar the cleanup reads recording it is kept, anything
   * else is removed. Best effort: the collector replaces the file from another process, so a sample written between
   * this read and the delete can still be removed, until the successor's next write.
   */
  invalidateOccupantSidecar(sessionName: string, keepGeneration?: string): void {
    const filePath = this.getSidecarPath(sessionName);
    try {
      if (keepGeneration !== undefined) {
        const sidecar = this.readSidecarAt(filePath);
        if (sidecar.ok && sidecar.data?.occupant_generation === keepGeneration) return;
      }
      if (existsSync(filePath)) unlinkSync(filePath);
    } catch {
      /* best-effort — a stale leftover is still gated by isFresh downstream */
    }
  }

  /** Read and parse a sidecar JSON file. Returns discriminated result. */
  readSidecar(sessionName: string): { ok: true; data: SidecarRaw } | { ok: false; reason: "missing_sidecar" | "parse_error" } {
    const canonical = this.readSidecarAt(this.getSidecarPath(sessionName));
    if (canonical.ok || canonical.reason !== "missing_sidecar") return canonical;
    return this.readSidecarAt(
      telemetrySidecarPath(legacyContextUsageDirectory(this.stateDir), sessionName),
    );
  }

  private readSidecarAt(filePath: string): { ok: true; data: SidecarRaw } | { ok: false; reason: "missing_sidecar" | "parse_error" } {
    try {
      if (!existsSync(filePath)) return { ok: false, reason: "missing_sidecar" };
      const content = readFileSync(filePath, "utf-8");
      const parsed = JSON.parse(content) as SidecarRaw;
      return { ok: true, data: parsed };
    } catch {
      return { ok: false, reason: "parse_error" };
    }
  }

  /** Read sidecar and normalize into ContextUsage in one step. */
  readAndNormalize(sessionName: string): ContextUsage {
    const result = this.readSidecar(sessionName);
    if (!result.ok) return this.unknownUsage(result.reason);
    return this.normalizeSample(result.data);
  }

  /** Read the latest Codex token_count event for a thread and normalize it. */
  readCodexAndNormalize(input: { threadId: string | null | undefined; sessionName: string }): ContextUsage {
    return this.readCodexInHome(input, seatRuntimeHomeBySession(this.db, input.sessionName, "codex"));
  }

  private readCodexInHome(input: { threadId: string | null | undefined; sessionName: string }, home?: string,
    use: CodexReaderUse = { kind: "cached", session: input.sessionName }): ContextUsage {
    const threadId = input.threadId?.trim();
    if (!threadId) return this.unknownUsage("no_data");
    const thread = this.readCodexThread(threadId, home, use);
    if (!thread?.rollout_path) return this.unknownUsage("no_data");

    const tokenEvent = this.readLatestCodexTokenCount(thread.rollout_path);
    if (!tokenEvent) return this.unknownUsage("no_data");

    return this.normalizeCodexTokenCount({
      event: tokenEvent,
      sessionName: input.sessionName,
      threadId,
      transcriptPath: thread.rollout_path,
    });
  }

  /** Live callers resolve the running home before reading; explicit/historical reads stay synchronous. */
  async readObservedCodexAndNormalize(input: { threadId: string | null | undefined; sessionName: string }, pass?: ObservationPass): Promise<ContextUsage> {
    this.sweepCodexStateReaders();
    if (!input.threadId?.trim()) return this.unknownUsage("no_data");
    if (!this.resolveCodexObservationHome) return this.readCodexAndNormalize(input);
    const selected = await this.resolveCodexObservationHome(input.sessionName, pass);
    if (selected.kind !== "home") this.releaseCodexSessionReaders(input.sessionName);
    return selected.kind === "unknown" ? this.unknownUsage("no_data") : this.readCodexInHome(input, selected.home,
      selected.kind === "stopped" ? { kind: "short-lived" } : { kind: "cached", session: input.sessionName });
  }

  async readObservedCodexTranscriptPathForSession(threadId: string | null | undefined, sessionName: string): Promise<string | null> {
    this.sweepCodexStateReaders();
    if (!threadId) return null;
    if (!this.resolveCodexObservationHome) return this.readCodexTranscriptPathForSession(threadId, sessionName);
    const selected = await this.resolveCodexObservationHome(sessionName);
    if (selected.kind !== "home") this.releaseCodexSessionReaders(sessionName);
    return selected.kind === "unknown" ? null : this.readCodexThread(threadId, selected.home,
      selected.kind === "stopped" ? { kind: "short-lived" } : { kind: "cached", session: sessionName })?.rollout_path ?? null;
  }

  /** Read a Pi seat's own spend from the usage entries its runner already posts, and normalize it. Pi posts no
   *  context-window sample, so the window size is unknown here and usedPercentage stays null: the token
   *  threshold and the burn series work from the cumulative counters, while a percent threshold honestly
   *  cannot (absent, never invented). Only `origin = 'own'` entries count, and only the seat's CURRENT Pi
   *  session: a fork's copied entries and an earlier launch are history, not this occupant's context.
   *  Until an entry reaches this launch's start, report no_data; after a resumed conversation posts,
   *  its whole session counts, including entries from before the relaunch. */
  readPiUsageAndNormalize(input: { nodeId: string; seatSession: string; sessionStartedAt: string }): ContextUsage {
    if (!hasPiUsageEntriesTable(this.db)) return this.unknownUsage("no_data");
    const row = this.db
      .prepare(
        `SELECT pi_session_id AS piSessionId,
                SUM(input_tokens + cache_read_tokens + cache_write_tokens) AS totalInput,
                SUM(output_tokens) AS totalOutput,
                MAX(entry_timestamp) AS sampledAt
           FROM pi_usage_entries
          WHERE seat_session = ? AND origin = 'own'
            AND pi_session_id = (
              SELECT pi_session_id FROM pi_usage_entries
               WHERE seat_session = ? AND origin = 'own'
               ORDER BY entry_timestamp DESC, id DESC LIMIT 1)
          GROUP BY pi_session_id`,
      )
      .get(input.seatSession, input.seatSession) as
        | { piSessionId: string; totalInput: number | null; totalOutput: number | null; sampledAt: string | null }
        | undefined;
    if (!row?.piSessionId || row.sampledAt === null) return this.unknownUsage("no_data");
    const sampledAtMs = Date.parse(row.sampledAt);
    const startedAtMs = parseSqliteUtcMs(input.sessionStartedAt);
    if (!Number.isFinite(sampledAtMs) || !Number.isFinite(startedAtMs) || sampledAtMs < startedAtMs) return this.unknownUsage("no_data");
    return {
      availability: "known",
      reason: null,
      source: "pi_usage_entries",
      usedPercentage: null,
      remainingPercentage: null,
      contextWindowSize: null,
      totalInputTokens: row.totalInput ?? 0,
      totalOutputTokens: row.totalOutput ?? 0,
      currentUsage: null,
      transcriptPath: null,
      sessionId: row.piSessionId,
      sessionName: input.seatSession,
      sampledAt: row.sampledAt,
      fresh: this.isFresh(row.sampledAt),
      clientCostEstimateUsd: null,
      occupantGeneration: this.resolveOccupantGeneration?.(input.nodeId) ?? null,
    };
  }

  /** Resolve an explicitly selected native thread, even before its first token count. */
  readCodexTranscriptPath(threadId: string, codexHome?: string): string | null {
    return this.readCodexThread(threadId, codexHome)?.rollout_path ?? null;
  }

  /** Read the recorded seat's transcript in its effective home, even before its first token count.
   *  A copied thread UUID in another seat's home is not evidence for this session. */
  readCodexTranscriptPathForSession(threadId: string | null | undefined, sessionName: string): string | null {
    if (!threadId) return null;
    return this.readCodexThread(threadId, seatRuntimeHomeBySession(this.db, sessionName, "codex"), { kind: "cached", session: sessionName })?.rollout_path ?? null;
  }

  /** Normalize raw sidecar data into a ContextUsage record. */
  normalizeSample(raw: SidecarRaw | null): ContextUsage {
    if (!raw) {
      return this.unknownUsage("missing_sidecar");
    }

    const cw = raw.context_window;
    // OMP's extension writes this sidecar from its own accounting; its percentage is not Claude's.
    const compactionRelative = raw.source !== "omp_extension" && countsAgainstCompactWindow(raw.claude_version);
    // `usedPercentage` is always of the full model window. Where Claude's own figure is not, derive it from the tokens;
    // without them only that value is unknown, never the compaction figure under the wrong name. The sample stays
    // known, so compaction and context states still have Claude's figure.
    const fullWindow = compactionRelative ? fullWindowPercentage(cw?.total_input_tokens, cw?.context_window_size) : null;
    if (!cw || typeof cw.used_percentage !== "number") {
      // Still unknown, but the conversation the sidecar names is kept: the first sample after a /clear can carry no
      // percentage yet, and a held compaction for the previous conversation must see that it changed (#2682). The
      // session name goes with it, so the name guards that read this row (resume-token discovery, session_mismatch)
      // still apply.
      const sessionId = typeof raw.session_id === "string" ? raw.session_id : null;
      return {
        ...this.unknownUsage("parse_error"),
        sessionId,
        sessionName: sessionId !== null && typeof raw.session_name === "string" ? raw.session_name : null,
        occupantGeneration: typeof raw.occupant_generation === "string" ? raw.occupant_generation : null,
        transcriptPath: typeof raw.transcript_path === "string" ? raw.transcript_path : null,
        sampledAt: typeof raw.sampled_at === "string" ? raw.sampled_at : null,
      };
    }

    const sampledAt = raw.sampled_at ?? null;
    const fresh = sampledAt ? this.isFresh(sampledAt) : false;

    return {
      availability: "known",
      reason: null,
      // An OMP seat's extension writes this same sidecar from OMP's own context accounting, and says so.
      source: raw.source === "omp_extension" ? "omp_extension_json" : "claude_statusline_json",
      usedPercentage: compactionRelative ? fullWindow : cw.used_percentage,
      remainingPercentage: !compactionRelative ? cw.remaining_percentage ?? null : fullWindow !== null ? 100 - fullWindow : null,
      compactionUsedPercentage: compactionRelative ? cw.used_percentage : null,
      contextWindowSize: cw.context_window_size ?? null,
      totalInputTokens: cw.total_input_tokens ?? null,
      totalOutputTokens: cw.total_output_tokens ?? null,
      currentUsage: this.normalizeCurrentUsage(cw.current_usage),
      configuredBudget: configuredBudget(raw.configured_budget_tokens, cw.context_window_size, cw.current_usage),
      transcriptPath: raw.transcript_path ?? null,
      sessionId: raw.session_id ?? null,
      sessionName: raw.session_name ?? null,
      sampledAt,
      fresh,
      clientCostEstimateUsd: typeof raw.cost?.total_cost_usd === "number" && Number.isFinite(raw.cost.total_cost_usd) ? raw.cost.total_cost_usd : null,
      occupantGeneration: typeof raw.occupant_generation === "string" ? raw.occupant_generation : null,
    };
  }

  /** Normalize a Codex token_count JSONL event into ContextUsage. */
  private normalizeCodexTokenCount(input: {
    event: CodexTokenCountEvent;
    sessionName: string;
    threadId: string;
    transcriptPath: string;
  }): ContextUsage {
    const info = input.event.payload?.info;
    const usage = info?.last_token_usage;
    const contextWindowSize = info?.model_context_window;

    if (!usage || typeof contextWindowSize !== "number" || contextWindowSize <= 0) {
      return this.unknownUsage("parse_error");
    }

    const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : null;
    const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : null;
    const totalTokens = typeof usage.total_tokens === "number"
      ? usage.total_tokens
      : (inputTokens ?? 0) + (outputTokens ?? 0);
    const usedPercentage = clampPercentage(Math.round((totalTokens / contextWindowSize) * 100));
    const remainingPercentage = clampPercentage(100 - usedPercentage);
    const sampledAt = input.event.timestamp ?? null;

    return {
      availability: "known",
      reason: null,
      source: "codex_token_count_jsonl",
      usedPercentage,
      remainingPercentage,
      contextWindowSize,
      totalInputTokens: inputTokens,
      totalOutputTokens: outputTokens,
      currentUsage: this.normalizeCurrentUsage({
        last_token_usage: usage,
        model_context_window: contextWindowSize,
      }),
      transcriptPath: input.transcriptPath,
      sessionId: input.threadId,
      sessionName: input.sessionName,
      sampledAt,
      fresh: sampledAt ? this.isFresh(sampledAt) : false,
    };
  }

  /** Persist a context usage record for a node. Upserts; a reading identical to the stored row writes nothing (#3895).
   * Returns the input object when accepted, a fallback object when rejected; only accepted observations belong in history. */
  persist(nodeId: string, usage: ContextUsage): ContextUsage {
    // Historical compaction readings keep their own generation pairing, even for a retired writer.
    settleClaudeCompactionAfter(this.db, nodeId, usage);
    let rejected = false;
    if (usage.availability === "known" || usage.sessionId || usage.occupantGeneration) {
      const reason = this.ownershipReason(nodeId, usage);
      if (reason) {
        rejected = true;
        this.rejectedSamples.set(nodeId, { reason, sampledAt: usage.sampledAt, sampleSessionName: usage.sessionName,
          sampleGeneration: usage.occupantGeneration ?? null, currentGeneration: this.currentGeneration(nodeId) });
        // A leftover writer must not erase the last owned sample, high or low. Consumers of this poll
        // receive that same accepted observation instead of continuing with the rejected raw reading.
        const current = this.db.prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1")
          .get(nodeId) as { session_name: string } | undefined;
        const previous = this.getForNode(nodeId, current?.session_name ?? null);
        if (previous.availability === "known" || previous.sessionId || previous.occupantGeneration) return previous;
        // Unknown current state must not carry the rejected conversation into pending compaction or resume reads.
        usage = { ...this.unknownUsage(reason), source: usage.source };
      }
    }
    if (!rejected) this.rejectedSamples.delete(nodeId);
    this.db.prepare(`
      INSERT INTO context_usage (
        node_id, session_id, session_name, availability, reason, source,
        used_percentage, remaining_percentage, context_window_size,
        total_input_tokens, total_output_tokens, current_usage,
        transcript_path, sampled_at, occupant_generation, configured_budget_tokens, compaction_used_percentage, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(node_id) DO UPDATE SET
        session_id = excluded.session_id,
        session_name = excluded.session_name,
        availability = excluded.availability,
        reason = excluded.reason,
        source = excluded.source,
        used_percentage = excluded.used_percentage,
        remaining_percentage = excluded.remaining_percentage,
        context_window_size = excluded.context_window_size,
        total_input_tokens = excluded.total_input_tokens,
        total_output_tokens = excluded.total_output_tokens,
        current_usage = excluded.current_usage,
        transcript_path = excluded.transcript_path,
        sampled_at = excluded.sampled_at,
        occupant_generation = excluded.occupant_generation,
        configured_budget_tokens = excluded.configured_budget_tokens,
        compaction_used_percentage = excluded.compaction_used_percentage,
        updated_at = datetime('now')
      -- #3895: a reading identical to the stored one changes no row, so the poll appends nothing to the WAL from the
      -- event loop. Only updated_at would have moved, and nothing reads it (sampled_at is the reading's own time).
      WHERE NOT (
          context_usage.session_id IS excluded.session_id AND
          context_usage.session_name IS excluded.session_name AND
          context_usage.availability IS excluded.availability AND
          context_usage.reason IS excluded.reason AND
          context_usage.source IS excluded.source AND
          context_usage.used_percentage IS excluded.used_percentage AND
          context_usage.remaining_percentage IS excluded.remaining_percentage AND
          context_usage.context_window_size IS excluded.context_window_size AND
          context_usage.total_input_tokens IS excluded.total_input_tokens AND
          context_usage.total_output_tokens IS excluded.total_output_tokens AND
          context_usage.current_usage IS excluded.current_usage AND
          context_usage.transcript_path IS excluded.transcript_path AND
          context_usage.sampled_at IS excluded.sampled_at AND
          context_usage.occupant_generation IS excluded.occupant_generation AND
          context_usage.configured_budget_tokens IS excluded.configured_budget_tokens)
    `).run(
      nodeId,
      usage.sessionId,
      usage.sessionName,
      usage.availability,
      usage.reason,
      usage.source,
      usage.usedPercentage,
      usage.remainingPercentage,
      usage.contextWindowSize,
      usage.totalInputTokens,
      usage.totalOutputTokens,
      usage.currentUsage,
      usage.transcriptPath,
      usage.sampledAt,
      usage.occupantGeneration ?? null,
      usage.configuredBudget?.tokens ?? null,
      usage.compactionUsedPercentage ?? null,
    );
    return usage;
  }

  /** Accepted runner events own current facts. The context table cannot revive a prior run or omitted component. */
  private runnerUsage(nodeId: string, sessionName: string): ContextUsage | null {
    const seat = this.db.prepare(`SELECT n.runtime,s.session_name,s.created_at FROM nodes n JOIN sessions s ON s.node_id=n.id
      WHERE n.id=? ORDER BY s.id DESC LIMIT 1`).get(nodeId) as { runtime: string | null; session_name: string; created_at: string } | undefined;
    // Pi's posted entries own its cumulative spend, not the generic runner context observation or a cached row.
    if (seat?.runtime === "pi") {
      if (seat.session_name !== sessionName) return this.unknownUsage("session_mismatch");
      return this.readPiUsageAndNormalize({ nodeId, seatSession: sessionName, sessionStartedAt: seat.created_at });
    }
    if (!this.runnerObservations) return null;
    // Preserve all existing built-in collectors.
    if (!seat || !seat.runtime || ["claude-code", "codex", "omp", "omp-tui", "terminal", "stub"].includes(seat.runtime)) return null;
    if (seat.session_name !== sessionName) return this.unknownUsage("session_mismatch");
    const read = this.runnerObservations.getRunnerObservation(nodeId, "context", { freshnessMs: FRESHNESS_THRESHOLD_MS, runtime: seat.runtime });
    if (!read.report) return this.unknownUsage(read.reason === "stale" || read.reason === "session_mismatch" ? read.reason : "no_data");
    const report = read.report, context = report.observations.context!;
    const percent = context.usedPercentage ?? (context.usedTokens !== undefined && context.windowTokens !== undefined
      ? context.usedTokens / context.windowTokens * 100 : null);
    return { ...this.unknownUsage("window_capacity_unknown"),
      availability: percent === null ? "unknown" : "known",
      reason: percent === null ? (context.windowTokens === undefined ? "window_capacity_unknown" : "no_data") : null,
      source: "runner_reported", usedPercentage: percent, remainingPercentage: percent === null ? null : 100 - percent,
      contextWindowSize: context.windowTokens ?? null, totalInputTokens: context.inputTokens ?? null,
      totalOutputTokens: context.outputTokens ?? null, currentUsage: context.usedTokens === undefined ? null : String(context.usedTokens),
      sessionId: report.observations.session?.nativeRef ?? null, sessionName, sampledAt: report.occurredAt, fresh: true };
  }

  /** Get context usage for a single node. Session-aware: mismatched session returns unknown. */
  getForNode(nodeId: string, currentSessionName: string | null): ContextUsage {
    const usage = this.readStoredForNode(nodeId, currentSessionName);
    return currentSessionName ? this.withRejection(nodeId, usage) : usage;
  }

  private readStoredForNode(nodeId: string, currentSessionName: string | null): ContextUsage {
    if (!currentSessionName) return this.unknownUsage("not_managed");
    currentSessionName = physicalSessionName(this.db, currentSessionName);
    const reported = this.runnerUsage(nodeId, currentSessionName);
    if (reported) return reported;

    const row = this.db.prepare("SELECT * FROM context_usage WHERE node_id = ?").get(nodeId) as ContextUsageRow | undefined;
    if (!row || row.source === "runner_reported") return this.unknownUsage("no_data");

    // Session mismatch guard: prevent stale cross-session inheritance
    if (row.session_name && row.session_name !== currentSessionName) {
      return this.unknownUsage("session_mismatch");
    }

    if (row.availability === "known" || row.session_id || row.occupant_generation) {
      const reason = this.ownershipReason(nodeId, { sessionId: row.session_id, sessionName: row.session_name,
        occupantGeneration: row.occupant_generation });
      if (reason) return this.unknownUsage(reason);
    }

    return this.rowToUsage(row);
  }

  /** Batch get context usage for multiple nodes. Session-aware per entry. */
  getForNodes(entries: Array<{ nodeId: string; currentSessionName: string | null }>): Map<string, ContextUsage> {
    const result = new Map<string, ContextUsage>();
    if (entries.length === 0) return result;

    entries = entries.map(entry => ({ ...entry, currentSessionName: entry.currentSessionName ? physicalSessionName(this.db, entry.currentSessionName) : null }));
    const nodeIds = entries.map((e) => e.nodeId);
    const sessionMap = new Map(entries.map((e) => [e.nodeId, e.currentSessionName]));

    const rows = this.db.prepare(
      `SELECT * FROM context_usage WHERE node_id IN (${nodeIds.map(() => "?").join(",")})`
    ).all(...nodeIds) as ContextUsageRow[];

    const rowMap = new Map(rows.map((r) => [r.node_id, r]));

    for (const entry of entries) {
      if (!entry.currentSessionName) {
        result.set(entry.nodeId, this.unknownUsage("not_managed"));
        continue;
      }

      const reported = this.runnerUsage(entry.nodeId, entry.currentSessionName);
      if (reported) { result.set(entry.nodeId, reported); continue; }
      const row = rowMap.get(entry.nodeId);
      if (!row || row.source === "runner_reported") {
        result.set(entry.nodeId, this.unknownUsage("no_data"));
        continue;
      }

      if (row.session_name && row.session_name !== entry.currentSessionName) {
        result.set(entry.nodeId, this.unknownUsage("session_mismatch"));
        continue;
      }

      if (row.availability === "known" || row.session_id || row.occupant_generation) {
        const reason = this.ownershipReason(entry.nodeId, { sessionId: row.session_id, sessionName: row.session_name,
          occupantGeneration: row.occupant_generation });
        if (reason) { result.set(entry.nodeId, this.unknownUsage(reason)); continue; }
      }

      result.set(entry.nodeId, this.rowToUsage(row));
    }

    for (const [nodeId, usage] of result) {
      if (sessionMap.get(nodeId)) result.set(nodeId, this.withRejection(nodeId, usage));
    }
    return result;
  }

  /** Create an unknown ContextUsage with an honest reason. */
  unknownUsage(reason: ContextUnknownReason): ContextUsage {
    return {
      availability: "unknown",
      reason,
      source: null,
      usedPercentage: null,
      remainingPercentage: null,
      contextWindowSize: null,
      totalInputTokens: null,
      totalOutputTokens: null,
      currentUsage: null,
      transcriptPath: null,
      sessionId: null,
      sessionName: null,
      sampledAt: null,
      fresh: false,
    };
  }

  /** Check if a sample timestamp is fresh. */
  private isFresh(sampledAt: string): boolean {
    try {
      const age = Date.now() - new Date(sampledAt).getTime();
      return age >= 0 && age < FRESHNESS_THRESHOLD_MS;
    } catch {
      return false;
    }
  }

  /** Convert a DB row to a ContextUsage, applying freshness. */
  private rowToUsage(row: ContextUsageRow): ContextUsage {
    const fresh = row.sampled_at ? this.isFresh(row.sampled_at) : false;
    return {
      availability: row.availability as ContextUsage["availability"],
      reason: row.reason as ContextUsage["reason"],
      source: row.source as ContextUsage["source"],
      usedPercentage: row.used_percentage,
      remainingPercentage: row.remaining_percentage,
      contextWindowSize: row.context_window_size,
      totalInputTokens: row.total_input_tokens,
      totalOutputTokens: row.total_output_tokens,
      currentUsage: row.current_usage,
      configuredBudget: row.source === "claude_statusline_json"
        ? configuredBudget(row.configured_budget_tokens, row.context_window_size, row.current_usage) : null,
      compactionUsedPercentage: row.compaction_used_percentage,
      transcriptPath: row.transcript_path,
      sessionId: row.session_id,
      occupantGeneration: row.occupant_generation ?? null,
      sessionName: row.session_name,
      sampledAt: row.sampled_at,
      fresh,
    };
  }

  private normalizeCurrentUsage(value: unknown): string | null {
    if (value == null) return null;
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  private readCodexThread(threadId: string, codexHome?: string, use: CodexReaderUse = { kind: "cached" }): CodexThreadRow | null {
    // A known seat supplies its own home. Without seat evidence, only the daemon's default is searched;
    // unrelated declarations (including stopped seats) must not open and keep private databases.
    const selected = codexHome ?? this.codexHome;
    const paths = selected || this.codexHomeDir
      ? resolveCodexDbPaths(this.codexHomeDir ?? "", "state", undefined, selected)
      : [];
    if (use.kind === "cached" && use.session) this.releaseCodexSessionReaders(use.session, new Set(paths));
    return this.findCodexThread(threadId, paths, use);
  }

  private findCodexThread(threadId: string, paths: string[], use: CodexReaderUse): CodexThreadRow | null {
    this.sweepCodexStateReaders();
    for (const dbPath of paths) {
      if (use.kind === "short-lived") {
        let db: Database.Database | undefined;
        try {
          db = new Database(dbPath, { readonly: true });
          const row = db.prepare("SELECT id, rollout_path FROM threads WHERE id = ? LIMIT 1").get(threadId) as CodexThreadRow | undefined;
          if (row?.rollout_path) return row;
        } catch { /* A missing or unreadable historical database is no reading. */ }
        finally { db?.close(); }
        continue;
      }
      const reader = this.codexStateReader(dbPath, use.session);
      if (!reader) continue;
      try {
        const row = reader.select.get(threadId) as CodexThreadRow | undefined;
        if (row?.rollout_path) return row;
      } catch {
        this.dropCodexStateReader(dbPath);
      }
    }
    return null;
  }

  /** A stopped/unknown seat releases its claim without evicting readers another running seat still uses. */
  private releaseCodexSessionReaders(session: string, keep = new Set<string>()): void {
    for (const [path, reader] of this.codexStateReaders) {
      if (!keep.has(path) && reader.sessions.delete(session) && reader.sessions.size === 0) this.dropCodexStateReader(path);
    }
  }

  private sweepCodexStateReaders(): void {
    const now = Date.now();
    if (now - this.codexStateSweptAt >= CODEX_STATE_PATHS_TTL_MS || now < this.codexStateSweptAt) {
      this.codexStateSweptAt = now;
      for (const [path, kept] of this.codexStateReaders) if (now - kept.used > CODEX_STATE_READER_IDLE_MS) this.dropCodexStateReader(path);
    }
  }

  private codexStateReader(dbPath: string, session?: string): CodexStateReader | null {
    const now = Date.now();
    let file: { dev: number; ino: number };
    try {
      file = statSync(dbPath);
    } catch {
      this.dropCodexStateReader(dbPath);
      return null;
    }
    const kept = this.codexStateReaders.get(dbPath);
    if (kept && kept.dev === file.dev && kept.ino === file.ino) {
      kept.used = now;
      if (session) kept.sessions.add(session);
      return kept;
    }
    this.dropCodexStateReader(dbPath);
    try {
      const db = new Database(dbPath, { readonly: true });
      try {
        const reader = { dev: file.dev, ino: file.ino, db, select: db.prepare("SELECT id, rollout_path FROM threads WHERE id = ? LIMIT 1"), used: now,
          sessions: new Set(session ? [session] : []) };
        this.codexStateReaders.set(dbPath, reader);
        return reader;
      } catch {
        db.close();
        return null;
      }
    } catch {
      return null;
    }
  }

  private dropCodexStateReader(dbPath: string): void {
    const kept = this.codexStateReaders.get(dbPath);
    if (!kept) return;
    this.codexStateReaders.delete(dbPath);
    try { kept.db.close(); } catch { /* Already closed. */ }
  }

  /** The newest token_count with a context measurement in the rollout's last CODEX_TOKEN_TAIL_BYTES. The context
   *  monitor reads it for every Codex seat on every poll, synchronously, and it is nearly always among the last lines:
   *  the read starts with a short tail and widens it fourfold until it finds one or covers the whole tail, so a seat
   *  costs a short read instead of decoding megabytes. Each window's answer is the whole tail's: every line after the
   *  one found lies inside the window, and a narrower window's first line, which may be cut, is never used. */
  private readLatestCodexTokenCount(rolloutPath: string): CodexTokenCountEvent | null {
    // Any failure to open, read or close the rollout is no reading (null), as it was when the tail was read in one call:
    // the close is inside this catch, so a close that fails after a good read still gives null.
    try {
      const fd = openSync(rolloutPath, "r");
      try {
        const size = fstatSync(fd).size;
        for (let window = Math.min(CODEX_TOKEN_FIRST_WINDOW_BYTES, CODEX_TOKEN_TAIL_BYTES); ; window = Math.min(CODEX_TOKEN_TAIL_BYTES, window * 4)) {
          const start = Math.max(0, size - window);
          const buffer = Buffer.alloc(size - start);
          readSync(fd, buffer, 0, buffer.length, start);
          const whole = start === 0 || window >= CODEX_TOKEN_TAIL_BYTES;
          // The whole tail keeps its first line, as this read always did.
          const found = latestCodexTokenCountIn(buffer, !whole);
          if (found || whole) return found;
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
  }
}

/** The tail a Codex token read covers, and the first, short window it tries. */
const CODEX_TOKEN_TAIL_BYTES = 4_000_000;
const CODEX_TOKEN_FIRST_WINDOW_BYTES = 64 * 1024;

const TOKEN_COUNT_MARKER = Buffer.from("\"token_count\"");

/** latestCodexTokenCount over a rollout window's bytes, decoding only the lines that name token_count: a window is mostly
 *  other events (tool output, messages), and decoding all of it on every poll is the cost. Lines end at a newline byte,
 *  which UTF-8 never uses inside a character, so each line decodes as it would from the whole window. `skipFirst` drops
 *  the window's first line, which a read that starts inside the file may have cut. */
function latestCodexTokenCountIn(buffer: Buffer, skipFirst: boolean): CodexTokenCountEvent | null {
  const firstEnd = skipFirst ? buffer.indexOf(0x0a) : -1;
  if (skipFirst && firstEnd < 0) return null;
  let newest = true;
  for (let at = buffer.lastIndexOf(TOKEN_COUNT_MARKER); at >= 0;) {
    const lineStart = buffer.lastIndexOf(0x0a, at) + 1;
    if (skipFirst && lineStart <= firstEnd) break;
    const newline = buffer.indexOf(0x0a, at);
    let line = buffer.toString("utf-8", lineStart, newline < 0 ? buffer.length : newline);
    // The whole-window read trimmed the window's end (trimEnd: every Unicode space and line end) before splitting it, so
    // the last line with any content lost its trailing spaces. Only the newest marked line can be that line.
    if (newest && onlySpacesAfter(buffer, newline)) line = line.trimEnd();
    newest = false;
    const found = latestCodexTokenCount([line]);
    if (found) return found;
    if (lineStart === 0) break;
    at = buffer.lastIndexOf(TOKEN_COUNT_MARKER, lineStart - 1);
  }
  return null;
}

/** Whether everything after `newline` (a line end's index, or -1 for none) is what String.prototype.trim removes. Bytes
 *  are checked first: any ASCII byte other than a space or control space ends the check without decoding. */
function onlySpacesAfter(buffer: Buffer, newline: number): boolean {
  if (newline < 0) return true;
  let ascii = true;
  for (let i = newline + 1; i < buffer.length; i++) {
    const byte = buffer[i]!;
    if (byte === 0x20 || (byte >= 0x09 && byte <= 0x0d)) continue;
    if (byte < 0x80) return false;
    ascii = false;
  }
  return ascii || buffer.toString("utf-8", newline + 1).trim() === "";
}

/** The newest token_count line, of these rollout lines in file order, that carries a context measurement. */
function latestCodexTokenCount(lines: string[]): CodexTokenCountEvent | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.includes("\"token_count\"")) continue;
    try {
      const parsed = JSON.parse(line) as CodexTokenCountEvent;
      if (parsed.payload?.type === "token_count") {
        // Native Codex also writes quota-only updates under token_count.
        // They carry no context measurement and must not replace its timestamp.
        if (parsed.payload.info == null && parsed.payload.rate_limits != null) continue;
        return parsed;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function clampPercentage(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/** The percentage that predicts losing context, for compaction and context states: Claude's own compaction figure
 *  where the sample carries one, else the full-window one. */
export function compactionBasisPercentage(usage: Pick<ContextUsage, "usedPercentage" | "compactionUsedPercentage">): number | null {
  return usage.compactionUsedPercentage ?? usage.usedPercentage;
}

/** Whether a sample can be read as a full-window measurement. A known sample carrying only Claude's compaction figure
 *  cannot, so it neither raises nor clears a full-window finding. */
export function hasFullWindowReading(usage: Pick<ContextUsage, "availability" | "usedPercentage" | "compactionUsedPercentage">): boolean {
  return usage.availability === "known" && (usage.usedPercentage !== null || usage.compactionUsedPercentage == null);
}

/** From Claude Code 2.1.336 the status line's `used_percentage` counts against the auto-compact window (the full
 *  window when auto-compact is off); before that, and when the version is unreadable, against the full window. */
function countsAgainstCompactWindow(version: string | null | undefined): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(typeof version === "string" ? version : "");
  if (!match) return false;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 336)));
}

/** `total_input_tokens` as a whole percentage of the model's full window; null when either is unreadable. */
function fullWindowPercentage(tokens: number | undefined, window: number | undefined): number | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0
    || typeof window !== "number" || !Number.isFinite(window) || window <= 0) return null;
  return clampPercentage(Math.round((tokens / window) * 100));
}

function safeHomeDir(): string | null {
  try {
    return os.homedir();
  } catch {
    return null;
  }
}

/** Derive a display-only ratio from the same sample as the raw percentage. */
function configuredBudget(tokens: number | null | undefined, window: number | null | undefined, current: unknown): ContextUsage["configuredBudget"] {
  if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0 || tokens > 1000000
    || typeof window !== "number" || !Number.isSafeInteger(window) || window <= 0 || tokens > window) return null;
  let usage = current;
  if (typeof usage === "string") {
    try { usage = JSON.parse(usage); } catch { usage = null; }
  }
  let usedPercentage: number | null = null;
  if (usage && typeof usage === "object" && !Array.isArray(usage)) {
    const counts = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
      .map(key => (usage as Record<string, unknown>)[key]);
    if (counts.every((count): count is number => typeof count === "number" && Number.isSafeInteger(count) && count >= 0)) {
      const used = counts.reduce((sum, count) => sum + count, 0);
      // Null/all-zero samples occur after compaction before the next response.
      if (Number.isSafeInteger(used) && used > 0) usedPercentage = Math.round(used / tokens * 100);
    }
  }
  return { tokens, usedPercentage, source: "CLAUDE_CODE_AUTO_COMPACT_WINDOW" };
}
