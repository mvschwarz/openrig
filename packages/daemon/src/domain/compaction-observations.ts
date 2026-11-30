/**
 * Issue #4219, PR 1: the observed-compaction record. One contract for every runtime: per node and occupant generation,
 * the compactions the runtime itself reported, with the context size seen before and after each.
 *
 * What counts: Claude, a SessionStart hook with source `compact` (the seat's own report); Pi, a persisted `compaction`
 * entry. A submitted /compact, a managed attempt that never reported, or a drop in tokens is not counted. Codex has no
 * confirmed signal yet and reads unknown. A missing reading is NULL, never 0.
 */
import type { Database } from "better-sqlite3";
import { parseSqliteUtcMs } from "./sqlite-time.js";

export type CompactionSource = "claude_session_start_compact" | "pi_compaction_entry";

/** `tokens_after` is the first context reading taken after the compaction; it can include the restore work the seat
 *  does right after. It is the size right after the compaction, not a settled floor. */
export const AFTER_BASIS_CLAUDE = "first_statusline_context_reading_after_compaction; may_include_restore_work";
export const AFTER_BASIS_PI = "first_assistant_turn_prompt_tokens_after_compaction; may_include_restore_work";

export interface CompactionObservation {
  observedAt: string;
  source: CompactionSource;
  /** Each of tokensBefore, tokensAfter and windowTokens is unknown (null) on its own, never 0. */
  tokensBefore: number | null;
  /** The context window size of the reading `tokensBefore` came from (Claude's statusline); null when unknown. */
  windowTokens: number | null;
  tokensAfter: number | null;
  afterAt: string | null;
  /** Where `tokensAfter` came from, naming that it may include restore work; null when `tokensAfter` is unknown. */
  afterBasis: string | null;
}

export type ObservedCompactionsStatus =
  | { status: "known"; reader: CompactionSource; /** Set when the count can miss compactions the runtime did report. */ lowerBound?: string; occupants: Array<{ occupantGeneration: string | null; count: number; observations: CompactionObservation[] }> }
  | { status: "unknown"; reader: null; reason: string };

/** Context tokens of a Claude statusline `current_usage` sample (input + cache creation + cache read); null when any
 *  part is missing, or the total is zero (a sample taken after a compaction, before the next response). */
export function claudeContextTokens(currentUsage: unknown): number | null {
  let usage = currentUsage;
  if (typeof usage === "string") {
    try { usage = JSON.parse(usage); } catch { return null; }
  }
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
  const counts = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
    .map((key) => (usage as Record<string, unknown>)[key]);
  if (!counts.every((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0)) return null;
  const total = counts.reduce((sum, n) => sum + n, 0);
  return total > 0 ? total : null;
}

const tableSeen = new WeakSet<Database>();
/** The table ships in a migration, so once seen it stays; checked once per database, not on every context sample. */
function hasTable(db: Database): boolean {
  if (tableSeen.has(db)) return true;
  const present = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='compaction_observations'").get();
  if (present) tableSeen.add(db);
  return present;
}

/** Record one observed compaction once (a replay of the same source key changes nothing). Never throws: the record is
 *  secondary to the hook or sample it rides on. */
export function recordCompactionObservation(db: Database, input: {
  nodeId: string; generation: string | null; runtime: string; source: CompactionSource; sourceKey: string;
  observedAt: string; tokensBefore: number | null; windowTokens?: number | null; tokensAfter?: number | null; afterAt?: string | null; afterBasis?: string | null;
}, recordedAt: string): boolean {
  try {
    if (!hasTable(db)) return false;
    return db.prepare(`INSERT OR IGNORE INTO compaction_observations
      (node_id, occupant_generation, runtime, source, source_key, observed_at, tokens_before, window_tokens, tokens_after, after_at, after_basis, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.nodeId, input.generation, input.runtime, input.source, input.sourceKey,
      input.observedAt, input.tokensBefore, input.windowTokens ?? null, input.tokensAfter ?? null, input.afterAt ?? null,
      input.tokensAfter == null ? null : input.afterBasis ?? null, recordedAt).changes > 0;
  } catch { return false; }
}

/** Claude: a compaction reported by the seat's SessionStart(compact) hook. `tokensBefore` is the last context reading
 *  the daemon held from before the report, from this occupant; unknown when that reading was already replaced. */
export function recordClaudeCompaction(db: Database, input: { nodeId: string; generation: string | null; observedAt: string }, recordedAt: string): void {
  let before: number | null = null, windowTokens: number | null = null;
  try {
    const row = db.prepare("SELECT availability, current_usage, sampled_at, occupant_generation, context_window_size FROM context_usage WHERE node_id = ?")
      .get(input.nodeId) as { availability: string; current_usage: string | null; sampled_at: string | null; occupant_generation: string | null; context_window_size: number | null } | undefined;
    const sampled = row?.sampled_at ? Date.parse(row.sampled_at) : NaN;
    if (row && row.availability === "known" && sampled < Date.parse(input.observedAt)
      && (row.occupant_generation === null || input.generation === null || row.occupant_generation === input.generation)) {
      before = claudeContextTokens(row.current_usage);
      if (before !== null && typeof row.context_window_size === "number" && row.context_window_size > 0) windowTokens = row.context_window_size;
    }
  } catch { /* unknown */ }
  recordCompactionObservation(db, { nodeId: input.nodeId, generation: input.generation, runtime: "claude-code", source: "claude_session_start_compact",
    sourceKey: `claude:${input.generation ?? ""}:${input.observedAt}`, observedAt: input.observedAt, tokensBefore: before, windowTokens }, recordedAt);
}

/** Claude: a context sample settles `tokens_after` of every compaction still waiting for one that was reported at or before
 *  the sample's time, when the sample shows a context size. The rule: each compaction gets the first sample taken AFTER IT,
 *  so two reports before one sample both take that sample, and a sample taken before a later compaction is never that
 *  later compaction's after (it was settled by the sample that followed it, or waits). A sample does not settle a compaction
 *  when a newer occupant booted between them, or when it is more than six hours later: that is not "the first reading
 *  right after", so the after stays unknown. The row's generation is not compared: an adoption keeps the live process while
 *  the statusline keeps its launch-time generation. Never throws. */
export function settleClaudeCompactionAfter(db: Database, nodeId: string, sample: { currentUsage: string | null; sampledAt: string | null }): void {
  try {
    const tokens = claudeContextTokens(sample.currentUsage);
    if (tokens === null || !sample.sampledAt || Number.isNaN(Date.parse(sample.sampledAt)) || !hasTable(db)) return;
    db.prepare(`UPDATE compaction_observations SET tokens_after = ?, after_at = ?, after_basis = ?
      WHERE node_id = ? AND source = 'claude_session_start_compact' AND tokens_after IS NULL AND observed_at <= ?
        AND julianday(?) - julianday(observed_at) <= 0.25
        AND NOT EXISTS (SELECT 1 FROM occupant_tenures t WHERE t.node_id = compaction_observations.node_id
                          AND julianday(t.boot_at) > julianday(observed_at) AND julianday(t.boot_at) <= julianday(?))`)
      .run(tokens, sample.sampledAt, AFTER_BASIS_CLAUDE, nodeId, sample.sampledAt, sample.sampledAt, sample.sampledAt);
  } catch { /* the record is secondary */ }
}

/** Pi: a persisted `compaction` entry. `tokensAfter` is the prompt size of the first assistant turn stored after it. */
export function recordPiCompactions(db: Database, input: { seatSession: string; nodeId: string | null; generation: string | null; piSessionId: string;
  compactions: Array<{ entryId: string; entryTimestamp: string; tokensBefore: number | null }> }, recordedAt: string): void {
  if (!input.nodeId) return;
  try {
    if (!hasTable(db)) return;
    // A relaunched runner's first post can carry compactions of an earlier occupant. Those predate this occupant's boot, so
    // they are not recorded under it (never attributed to a generation that did not produce them). Boot unknown: recorded
    // with no generation, which reads as an unattributed occupant, not as this one.
    const tenure = input.generation ? db.prepare("SELECT boot_at FROM occupant_tenures WHERE node_id = ? AND generation_uuid = ?")
      .get(input.nodeId, input.generation) as { boot_at: string } | undefined : undefined;
    const boot = tenure ? parseSqliteUtcMs(tenure.boot_at) : NaN;
    for (const c of input.compactions) {
      if (Number.isFinite(boot) && Date.parse(c.entryTimestamp) < boot) continue;
      recordCompactionObservation(db, { nodeId: input.nodeId, generation: Number.isFinite(boot) ? input.generation : null, runtime: "pi", source: "pi_compaction_entry",
        sourceKey: `pi:${input.piSessionId}:${c.entryId}`, observedAt: c.entryTimestamp, tokensBefore: c.tokensBefore }, recordedAt);
    }
    // Settle any Pi compaction of this session still without an after reading from the stored assistant turns. This
    // runs on every post: the turn that answers a compaction usually arrives in a later post than the entry itself.
    const waiting = db.prepare("SELECT id, source_key, observed_at FROM compaction_observations WHERE node_id = ? AND source = 'pi_compaction_entry' AND tokens_after IS NULL AND source_key LIKE ?")
      .all(input.nodeId, `pi:${input.piSessionId}:%`) as Array<{ id: number; source_key: string; observed_at: string }>;
    const turn = db.prepare(`SELECT entry_timestamp, input_tokens + cache_read_tokens + cache_write_tokens AS prompt FROM pi_usage_entries
      WHERE pi_session_id = ? AND kind = 'assistant' AND origin <> 'inherited' AND entry_timestamp > ? ORDER BY entry_timestamp ASC LIMIT 1`);
    const set = db.prepare("UPDATE compaction_observations SET tokens_after = ?, after_at = ?, after_basis = ? WHERE id = ? AND tokens_after IS NULL");
    for (const w of waiting) {
      const t = turn.get(input.piSessionId, w.observed_at) as { entry_timestamp: string; prompt: number } | undefined;
      if (t && t.prompt > 0) set.run(t.prompt, t.entry_timestamp, AFTER_BASIS_PI, w.id);
    }
  } catch { /* the record is secondary */ }
}

/** What the read surface serves for a seat: the runtime's observed compactions by occupant, or unknown. */
export function readObservedCompactions(db: Database, nodeId: string, runtime: string | null): ObservedCompactionsStatus {
  const reader: CompactionSource | null = runtime === "claude-code" ? "claude_session_start_compact" : runtime === "pi" ? "pi_compaction_entry" : null;
  if (!reader) return { status: "unknown", reader: null, reason: runtime === "codex" ? "codex_signal_not_confirmed" : "runtime_not_integrated" };
  try {
    if (!hasTable(db)) return { status: "unknown", reader: null, reason: "record_unavailable" };
    // Pi compactions arrive through the usage-facts pipeline, which is off unless the seat runs with it: without any
    // stored Pi usage fact for the seat, "none" would be a false zero, so it reads unknown.
    if (reader === "pi_compaction_entry") {
      const reporting = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pi_usage_entries'").get()
        && db.prepare("SELECT 1 FROM pi_usage_entries WHERE node_id = ? LIMIT 1").get(nodeId);
      if (!reporting) return { status: "unknown", reader: null, reason: "pi_usage_facts_not_reported" };
    }
    const rows = db.prepare(`SELECT occupant_generation AS gen, observed_at, source, tokens_before, window_tokens, tokens_after, after_at, after_basis
      FROM compaction_observations WHERE node_id = ? AND source = ? ORDER BY observed_at ASC, id ASC`).all(nodeId, reader) as Array<{
      gen: string | null; observed_at: string; source: CompactionSource; tokens_before: number | null; window_tokens: number | null; tokens_after: number | null; after_at: string | null; after_basis: string | null }>;
    const byGen = new Map<string | null, CompactionObservation[]>();
    for (const r of rows) {
      const list = byGen.get(r.gen) ?? [];
      list.push({ observedAt: r.observed_at, source: r.source, tokensBefore: r.tokens_before, windowTokens: r.window_tokens, tokensAfter: r.tokens_after, afterAt: r.after_at, afterBasis: r.after_basis });
      byGen.set(r.gen, list);
    }
    return { status: "known", reader,
      ...(reader === "pi_compaction_entry" ? { lowerBound: "Pi compaction entries without usage are not counted" } : {}),
      occupants: [...byGen].map(([occupantGeneration, observations]) => ({ occupantGeneration, count: observations.length, observations })) };
  } catch { return { status: "unknown", reader: null, reason: "record_unavailable" }; }
}
