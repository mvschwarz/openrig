/**
 * Issue #4219, PR 1: the observed-compaction metric. One contract for every runtime: per node and occupant, the
 * compactions the runtime itself reported, with the context size seen before and after each.
 *
 * The count is derived from records OpenRig already keeps, not counted again: Claude, the accepted SessionStart(compact)
 * `agent.activity` events (the same ones the compaction enforcer reads); Pi, the usage-bearing `compaction` rows in
 * pi_usage_entries. Only what those records lose is stored, in compaction_readings: the context size before and after.
 * A submitted /compact, a managed attempt that never reported, or a drop in tokens is not counted. Codex has no
 * confirmed signal yet and reads unknown. A missing reading is NULL, never 0.
 */
import type { Database } from "better-sqlite3";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { SessionRegistry } from "./session-registry.js";

export type CompactionSource = "claude_session_start_compact" | "pi_compaction_entry";

/** `tokens_after` is the first context reading taken after the compaction; it can include the restore work the seat
 *  does right after. It is the size right after the compaction, not a settled floor. */
export const AFTER_BASIS_CLAUDE = "first_statusline_context_reading_after_compaction; may_include_restore_work";
export const AFTER_BASIS_PI = "first_assistant_turn_prompt_tokens_after_compaction; may_include_restore_work";

export interface CompactionObservation {
  observedAt: string;
  source: CompactionSource;
  /** Decided when the report was recorded, from the session id the seat has stored. "own": the id is one of the seat's own
   *  sessions (counted). "foreign": the id is another seat's recorded session (listed, never counted). "unresolved": it
   *  could not be told (no stamp, or an id that matches no recorded session); listed, never counted. Pi entries are the
   *  seat's own once completed. */
  provenance: "own" | "foreign" | "unresolved";
  /** Each of tokensBefore, tokensAfter and windowTokens is unknown (null) on its own, never 0. */
  tokensBefore: number | null;
  /** The context window size of the reading `tokensBefore` came from (Claude's statusline); null when unknown. */
  windowTokens: number | null;
  tokensAfter: number | null;
  afterAt: string | null;
  /** Where `tokensAfter` came from, naming that it may include restore work; null when `tokensAfter` is unknown. */
  afterBasis: string | null;
}

export interface OccupantCompactions {
  /** null: the reports carried no generation (or Pi's occupant boot is unknown); they belong to no known occupant. */
  occupantGeneration: string | null;
  /** True for the occupant now sitting in the seat, including one a no-launch adoption continued. */
  current: boolean;
  /** Compactions confirmed as the seat's own for this occupant. Read this, not a total of the three numbers. */
  count: number;
  /** Reports that could not be told apart (no stamp, or an unmatched session): listed, never in `count`. */
  unresolvedCount: number;
  /** Reports whose session id is another seat's recorded session: listed, never in `count`. */
  foreignCount: number;
  observations: CompactionObservation[];
}

export type ObservedCompactionsStatus =
  | { status: "known"; reader: CompactionSource; /** Set when the count can miss compactions the runtime did report. */ lowerBound?: string;
      occupants: OccupantCompactions[] }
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
  const present = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='compaction_readings'").get();
  if (present) tableSeen.add(db);
  return present;
}

const safeCount = (n: unknown): number | null => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null);

/** SQL over an `events.payload`: a SessionStart(compact) that names no sub-agent. A sub-agent's compaction runs the seat's
 *  hooks and names its agent (`activity.hookAgentId`); it isn't the seat's compaction, so the count and the enforcer's read
 *  ("compacted on its own") both leave it out. No agent named (null, or absent from an older relay) reads as before. */
export const SUBAGENT_REPORT_EXCLUDED = "COALESCE(json_extract(payload, '$.activity.hookAgentId'), '') = ''";

/** Claude: the readings for one accepted SessionStart(compact) event, keyed to its `seq`. `tokensBefore` is the last
 *  context reading the daemon held from before the report and after the node's previous compaction, and only from the same known occupant: a reading with no
 *  generation, or a report with none, is not shown to be the same occupant, so the reading stays unknown. A replay of
 *  the same report (same generation, time and session) keeps the first one's readings. Never throws: the readings are secondary
 *  to the hook they ride on. */
export function recordClaudeCompactionReading(db: Database, input: { nodeId: string; eventSeq: number; generation: string | null; observedAt: string; hookSessionId?: string | null }, recordedAt: string): void {
  try {
    if (!hasTable(db) || !Number.isSafeInteger(input.eventSeq)) return;
    // A replay is the same generation, time and session id (the key the observations use); a report from another session at
    // that moment keeps its own reading. Reports with no id share the empty id.
    if (db.prepare(`SELECT 1 FROM compaction_readings r JOIN events e ON e.seq = r.event_seq
      WHERE r.node_id = ? AND r.source = 'claude_session_start_compact' AND r.generation IS ? AND r.observed_at = ?
        AND COALESCE(json_extract(e.payload, '$.activity.hookSessionId'), '') = ?`)
      .get(input.nodeId, input.generation, input.observedAt, input.hookSessionId ?? "")) return;
    let before: number | null = null, windowTokens: number | null = null;
    const row = db.prepare("SELECT availability, current_usage, sampled_at, occupant_generation, context_window_size FROM context_usage WHERE node_id = ?")
      .get(input.nodeId) as { availability: string; current_usage: string | null; sampled_at: string | null; occupant_generation: string | null; context_window_size: number | null } | undefined;
    const sampled = row?.sampled_at ? Date.parse(row.sampled_at) : NaN;
    // The reading must also fall inside this compaction's own interval: after the previous compaction of the node, or it
    // is that earlier compaction's before (C1 then C2 with no sample between leaves C2's before unknown).
    const previous = db.prepare(`SELECT observed_at FROM compaction_readings WHERE node_id = ? AND source = 'claude_session_start_compact'
      AND julianday(observed_at) < julianday(?) ORDER BY julianday(observed_at) DESC LIMIT 1`).get(input.nodeId, input.observedAt) as { observed_at: string } | undefined;
    if (row && row.availability === "known" && sampled < Date.parse(input.observedAt)
      && (!previous || sampled > Date.parse(previous.observed_at))
      && input.generation !== null && row.occupant_generation === input.generation) {
      before = claudeContextTokens(row.current_usage);
      if (before !== null && typeof row.context_window_size === "number" && row.context_window_size > 0) windowTokens = row.context_window_size;
    }
    // A report made at the moment of one already settled shares that interval's after; it must not wait for a later sample.
    const settled = db.prepare(`SELECT tokens_after, after_at, after_basis FROM compaction_readings WHERE node_id = ? AND source = 'claude_session_start_compact'
      AND generation IS ? AND observed_at = ? AND tokens_after IS NOT NULL LIMIT 1`).get(input.nodeId, input.generation, input.observedAt) as
      { tokens_after: number; after_at: string | null; after_basis: string | null } | undefined;
    db.prepare(`INSERT OR IGNORE INTO compaction_readings (node_id, source, event_seq, generation, observed_at, tokens_before, window_tokens, tokens_after, after_at, after_basis, recorded_at)
      VALUES (?, 'claude_session_start_compact', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.nodeId, input.eventSeq, input.generation, input.observedAt, before, windowTokens, settled?.tokens_after ?? null, settled?.after_at ?? null, settled?.after_basis ?? null, recordedAt);
  } catch { /* unknown */ }
}

/** Claude: a context sample settles `tokens_after` of the compaction whose interval it falls in: the newest one reported at
 *  or before the sample's time. Each reading belongs to its own compaction's interval, so with C1, C2, S1, S2 only S1 is
 *  C2's after (S2 follows a compaction already settled); C1 had no sample between it and C2 and stays unknown. The sample
 *  and the compaction must name the same known occupant (a missing generation on either side is not the same occupant),
 *  and the sample must be within six hours of it: not "the first reading right after" otherwise. Samples with no context
 *  size settle nothing. Never throws. */
export function settleClaudeCompactionAfter(db: Database, nodeId: string, sample: { currentUsage: string | null; sampledAt: string | null; occupantGeneration?: string | null }): void {
  try {
    const tokens = claudeContextTokens(sample.currentUsage);
    if (tokens === null || !sample.sampledAt || Number.isNaN(Date.parse(sample.sampledAt)) || !sample.occupantGeneration || !hasTable(db)) return;
    const newest = db.prepare(`SELECT id, generation, observed_at, tokens_after FROM compaction_readings
      WHERE node_id = ? AND source = 'claude_session_start_compact' AND julianday(observed_at) <= julianday(?)
        AND julianday(?) - julianday(observed_at) <= 0.25
      ORDER BY julianday(observed_at) DESC, id DESC LIMIT 1`).get(nodeId, sample.sampledAt, sample.sampledAt) as
      { id: number; generation: string | null; observed_at: string; tokens_after: number | null } | undefined;
    if (!newest || newest.tokens_after !== null || newest.generation !== sample.occupantGeneration) return;
    // Every report made at that same moment (another session's, say) belongs to the same interval and settles with it.
    db.prepare(`UPDATE compaction_readings SET tokens_after = ?, after_at = ?, after_basis = ?
      WHERE node_id = ? AND source = 'claude_session_start_compact' AND generation IS ? AND observed_at = ? AND tokens_after IS NULL`)
      .run(tokens, sample.sampledAt, AFTER_BASIS_CLAUDE, nodeId, newest.generation, newest.observed_at);
  } catch { /* the record is secondary */ }
}

/** Pi: the readings for the own `compaction` entries a runner has just posted (their usage rows are already stored in
 *  pi_usage_entries, which is the count). `tokensBefore` is Pi's own figure, a safe non-negative integer or unknown; the
 *  entry is kept either way. `completed` is the runner's word that the entry holds a finished result: only a completed
 *  entry is the seat's own and counts; unknown (null, a runner that doesn't say) is unresolved; an unfinished one is not
 *  shown. A replay fills a completion the first post lacked, and never overwrites one. `tokensAfter` is the prompt size of the first assistant turn stored
 *  after the entry and before the session's next compaction. It runs on every post, since the turn that answers a
 *  compaction usually arrives in a later post than the entry itself. Never throws. */
export function recordPiCompactions(db: Database, input: { nodeId: string | null; piSessionId: string;
  compactions: Array<{ entryId: string; entryTimestamp: string; tokensBefore: unknown; completed: boolean | null }> }, recordedAt: string): void {
  if (!input.nodeId) return;
  try {
    if (!hasTable(db)) return;
    const insert = db.prepare(`INSERT OR IGNORE INTO compaction_readings (node_id, source, pi_session_id, pi_entry_id, observed_at, tokens_before, completed, recorded_at)
      VALUES (?, 'pi_compaction_entry', ?, ?, ?, ?, ?, ?)`);
    // A replay fills a completion the first post did not carry; a value already recorded is never overwritten.
    const fill = db.prepare("UPDATE compaction_readings SET completed = ? WHERE pi_session_id = ? AND pi_entry_id = ? AND completed IS NULL AND ? IS NOT NULL");
    for (const c of input.compactions) {
      const done = c.completed === null ? null : c.completed ? 1 : 0;
      insert.run(input.nodeId, input.piSessionId, c.entryId, c.entryTimestamp, safeCount(c.tokensBefore), done, recordedAt);
      fill.run(done, input.piSessionId, c.entryId, done);
    }
    // The turn must name the compaction's own occupant: an unknown generation on either side never pairs with a known one.
    const waiting = db.prepare(`SELECT r.id, r.observed_at, e.occupant_generation AS gen FROM compaction_readings r
      JOIN pi_usage_entries e ON e.pi_session_id = r.pi_session_id AND e.entry_id = r.pi_entry_id AND e.kind = 'compaction'
      WHERE r.node_id = ? AND r.pi_session_id = ? AND r.tokens_after IS NULL AND e.occupant_generation IS NOT NULL`)
      .all(input.nodeId, input.piSessionId) as Array<{ id: number; observed_at: string; gen: string }>;
    // Times are compared as instants (julianday), never as text: a runner may write an offset, and "...+01:00" sorts after
    // "...Z" however early it is. One SQLite can't read is NULL: it never pairs, so it can't pin a wrong floor.
    const turn = db.prepare(`SELECT entry_timestamp, input_tokens + cache_read_tokens + cache_write_tokens AS prompt FROM pi_usage_entries
      WHERE pi_session_id = ? AND kind = 'assistant' AND origin <> 'inherited' AND occupant_generation = ? AND julianday(entry_timestamp) > julianday(?)
        AND julianday(entry_timestamp) < COALESCE((SELECT MIN(julianday(entry_timestamp)) FROM pi_usage_entries WHERE pi_session_id = ? AND kind = 'compaction' AND julianday(entry_timestamp) > julianday(?)), 1e9)
      ORDER BY julianday(entry_timestamp) ASC, id ASC LIMIT 1`);
    const set = db.prepare("UPDATE compaction_readings SET tokens_after = ?, after_at = ?, after_basis = ? WHERE id = ? AND tokens_after IS NULL");
    for (const w of waiting) {
      const t = turn.get(input.piSessionId, w.gen, w.observed_at, input.piSessionId, w.observed_at) as { entry_timestamp: string; prompt: number } | undefined;
      if (t && t.prompt > 0) set.run(t.prompt, t.entry_timestamp, AFTER_BASIS_PI, w.id);
    }
  } catch { /* the record is secondary */ }
}

interface Reading { tokens_before: number | null; window_tokens: number | null; tokens_after: number | null; after_at: string | null; after_basis: string | null }
const observation = (observedAt: string, source: CompactionSource, provenance: CompactionObservation["provenance"], r: Reading | undefined): CompactionObservation => ({
  observedAt, source, provenance, tokensBefore: r?.tokens_before ?? null, windowTokens: r?.window_tokens ?? null,
  tokensAfter: r?.tokens_after ?? null, afterAt: r?.after_at ?? null, afterBasis: r?.tokens_after == null ? null : r.after_basis ?? null,
});

/** The raw compact reports of a node as recorded (seq, generation, time, session id, the ownership stamp), kept per database
 *  and node so a read costs one `max(seq)` and the events newer than the last read, not a scan of the node's whole history.
 *  Only these raw rows are cached: grouping, dedup, provenance mapping, the current occupant and the readings join are
 *  worked out again on every read. Events are append-only (AUTOINCREMENT) and agent.activity is never pruned, so an
 *  entry is valid until the node's highest seq falls below what was read or its newest cached report is gone; then it
 *  is dropped and rebuilt. Only the newest cached report is checked: an older one deleted while newer events remain would keep
 *  being served, which cannot happen to an append-only log that is neither pruned nor erased. A restart starts cold, with one full scan per node. */
type CompactReport = { seq: number; gen: string | null; at: string | null; ownership: string | null; sid: string | null };
const COMPACT_CACHE_NODES = 256;
let compactCaches = new WeakMap<Database, Map<string, { lastSeq: number; reports: CompactReport[] }>>();
/** For tests: forget everything cached. */
export function resetCompactionReadCache(): void { compactCaches = new WeakMap(); }
/** For tests: how many nodes the cache holds for a database, or with a node, how many reports it holds for it. */
export function compactionReadCacheSize(db: Database, nodeId?: string): number {
  const cache = compactCaches.get(db);
  return nodeId === undefined ? cache?.size ?? 0 : cache?.get(nodeId)?.reports.length ?? 0;
}

function compactReports(db: Database, nodeId: string): CompactReport[] {
  let cache = compactCaches.get(db);
  if (!cache) compactCaches.set(db, cache = new Map());
  const top = (db.prepare("SELECT MAX(seq) AS m FROM events WHERE node_id = ? AND type = 'agent.activity'").get(nodeId) as { m: number | null }).m ?? 0;
  let entry = cache.get(nodeId);
  if (entry) {
    const newest = entry.reports.at(-1);
    if (top < entry.lastSeq || (newest && !db.prepare("SELECT 1 FROM events WHERE seq = ? AND node_id = ?").get(newest.seq, nodeId))) { cache.delete(nodeId); entry = undefined; }
  }
  if (!entry) {
    if (cache.size >= COMPACT_CACHE_NODES) cache.delete(cache.keys().next().value!); // the oldest inserted: removed nodes cannot grow this without bound
    entry = { lastSeq: 0, reports: [] };
    cache.set(nodeId, entry);
  }
  if (top > entry.lastSeq) {
    // Only a compact SessionStart can match, so the cheap text test runs before the JSON reads; the (node, type, seq) index bounds the scan.
    const added = db.prepare(`SELECT seq, json_extract(payload, '$.activity.generation') AS gen, json_extract(payload, '$.activity.eventAt') AS at,
        json_extract(payload, '$.activity.sessionOwnership') AS ownership, json_extract(payload, '$.activity.hookSessionId') AS sid FROM events
      WHERE node_id = ? AND type = 'agent.activity' AND seq > ? AND instr(payload, 'compact') > 0
        AND json_extract(payload, '$.activity.rawEvent') = 'SessionStart' AND json_extract(payload, '$.activity.rawSubtype') = 'compact'
        AND ${SUBAGENT_REPORT_EXCLUDED}
      ORDER BY seq ASC`).all(nodeId, entry.lastSeq) as CompactReport[];
    entry.reports.push(...added);
    entry.lastSeq = Math.max(top, added.at(-1)?.seq ?? 0); // an event that landed between the two statements is not read again next time
  }
  return entry.reports;
}

/** What the read surface serves for a seat: the runtime's observed compactions by occupant, or unknown. The current
 *  occupant is marked and listed first. It is the live generation plus any no-launch adoption continuation of it, the rule
 *  findCompactSessionStart uses; a report from before a real launch or handover stays with its own occupant. */
export function readObservedCompactions(db: Database, nodeId: string, runtime: string | null): ObservedCompactionsStatus {
  const reader: CompactionSource | null = runtime === "claude-code" ? "claude_session_start_compact" : runtime === "pi" ? "pi_compaction_entry" : null;
  if (!reader) return { status: "unknown", reader: null, reason: runtime === "codex" ? "codex_signal_not_confirmed" : "runtime_not_integrated" };
  try {
    if (!hasTable(db)) return { status: "unknown", reader: null, reason: "record_unavailable" };
    const registry = new SessionRegistry(db);
    const live = registry.currentOccupantTenure(nodeId)?.generationUuid ?? null;
    const isCurrent = (gen: string | null): boolean => gen !== null && live !== null
      && (gen === live || (registry.isOccupantGenerationRegistered(nodeId, gen) && registry.isOccupantContinuedByAdoption(nodeId, gen)));
    const groups = new Map<string | null, OccupantCompactions>();
    const group = (gen: string | null): OccupantCompactions => {
      const key = isCurrent(gen) ? live : gen;
      let g = groups.get(key);
      if (!g) groups.set(key, g = { occupantGeneration: key, current: key !== null && key === live, count: 0, unresolvedCount: 0, foreignCount: 0, observations: [] });
      return g;
    };
    const add = (gen: string | null, o: CompactionObservation): void => {
      const g = group(gen);
      g.observations.push(o);
      if (o.provenance === "own") g.count += 1; else if (o.provenance === "foreign") g.foreignCount += 1; else g.unresolvedCount += 1;
    };
    if (reader === "claude_session_start_compact") {
      const readings = new Map((db.prepare("SELECT event_seq, tokens_before, window_tokens, tokens_after, after_at, after_basis FROM compaction_readings WHERE node_id = ? AND event_seq IS NOT NULL")
        .all(nodeId) as Array<Reading & { event_seq: number }>).map((r) => [r.event_seq, r]));
      const events = compactReports(db, nodeId);
      const seen = new Set<string>();
      for (const e of events) {
        if (!e.at || Number.isNaN(Date.parse(e.at))) continue;
        const key = `${e.gen ?? ""}|${e.at}|${e.sid ?? ""}`; // a replay of one report is one compaction; reports from different sessions at one moment stay apart
        if (seen.has(key)) continue;
        seen.add(key);
        add(e.gen, observation(e.at, reader, e.ownership === "own" ? "own" : e.ownership === "foreign" ? "foreign" : "unresolved", readings.get(e.seq)));
      }
    } else {
      // Pi compactions arrive through the usage-facts pipeline, which is off unless the seat runs with it: without any
      // stored Pi usage fact for the seat, "none" would be a false zero, so it reads unknown.
      const reporting = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pi_usage_entries'").get()
        && db.prepare("SELECT 1 FROM pi_usage_entries WHERE node_id = ? LIMIT 1").get(nodeId);
      if (!reporting) return { status: "unknown", reader: null, reason: "pi_usage_facts_not_reported" };
      const entries = db.prepare(`SELECT e.entry_timestamp AS at, e.occupant_generation AS gen, t.boot_at AS boot,
          r.tokens_before, r.window_tokens, r.tokens_after, r.after_at, r.after_basis, r.completed
        FROM pi_usage_entries e
        LEFT JOIN compaction_readings r ON r.pi_session_id = e.pi_session_id AND r.pi_entry_id = e.entry_id
        LEFT JOIN occupant_tenures t ON t.node_id = e.node_id AND t.generation_uuid = e.occupant_generation
        WHERE e.node_id = ? AND e.kind = 'compaction' AND e.origin = 'own' AND (r.completed IS NULL OR r.completed = 1)
        ORDER BY e.entry_timestamp ASC, e.id ASC`).all(nodeId) as Array<Reading & { at: string; gen: string | null; boot: string | null; completed: number | null }>;
      for (const e of entries) {
        // An entry is attributed to the occupant whose runner posted it only when it was made after that occupant booted.
        // One made before (a relaunched runner's first post carries its predecessor's) is left out, not credited to this
        // occupant. Boot unknown: it stays, under no known occupant.
        // A time that can't be read is never a compaction of the seat: not counted, and it can't become the latest one.
        const at = parseSqliteUtcMs(e.at);
        if (!Number.isFinite(at)) continue;
        const boot = e.boot ? parseSqliteUtcMs(e.boot) : NaN;
        if (Number.isFinite(boot) && at < boot) continue;
        add(Number.isFinite(boot) ? e.gen : null, observation(e.at, reader, e.completed === 1 ? "own" : "unresolved", e));
      }
    }
    if (live !== null && !groups.has(live)) group(live);
    const occupants = [...groups.values()].sort((a, b) => Number(b.current) - Number(a.current));
    return { status: "known", reader,
      ...(reader === "pi_compaction_entry" ? { lowerBound: "Pi compaction entries without usage are not counted, and entries made before the posting occupant booted are left out" } : {}),
      occupants };
  } catch { return { status: "unknown", reader: null, reason: "record_unavailable" }; }
}

/** What a watchdog count or floor condition reads for one seat: the CURRENT occupant's own compactions since its launch,
 *  as of the last event the reader had seen. Unknown is never 0 and never fires. `count` is own reports only, so it is a
 *  lower bound while `unresolvedCount` is above zero (and for Pi, while `lowerBound` is named). The floor is the latest
 *  own compaction's own `tokensAfter` and nothing else: with no own compaction yet, or a later one not yet settled, it is
 *  unknown, and an older compaction's floor is never used in its place. */
export type CompactionCondition =
  | { status: "unknown"; reason: string; launchKey: string | null }
  | {
    status: "known"; launchKey: string; occupantGeneration: string;
    count: number; unresolvedCount: number; foreignCount: number;
    /** The newest event seq the reader had read when this was computed (Claude); null where the reader has no event cursor (Pi). */
    asOfSeq: number | null;
    /** When the newest own report counted was made; null with no own report. */
    lastReportAt: string | null;
    lowerBound?: string;
    floor:
      | { status: "known"; tokens: number; compactionAt: string; afterAt: string | null; afterBasis: string | null }
      | { status: "unknown"; reason: "no_own_compaction_yet" | "after_not_settled" | "newer_unresolved" };
  };

function hasTenure(db: Database, nodeId: string): boolean {
  try { return db.prepare("SELECT 1 FROM occupant_tenures WHERE node_id = ? LIMIT 1").get(nodeId) !== undefined; } catch { return false; }
}

export function readCompactionCondition(db: Database, nodeId: string, runtime: string | null): CompactionCondition {
  // The launch key does not depend on the reading: an unknown reading carries it too, so "already told for this launch"
  // is decided the same way whatever a later reading turns out to be.
  let launchKey: string | null = null;
  try { launchKey = new SessionRegistry(db).occupantLaunchKey(nodeId); } catch { /* no ledger: no key */ }
  const read = readObservedCompactions(db, nodeId, runtime);
  if (read.status === "unknown") {
    // The launch check comes first: a seat that has tenures but no OpenRig launch (adopted or attached) can never be counted,
    // whatever its runtime has yet to report, so "a later reading will act" would be untrue. No tenure at all and an unreadable
    // record keep their own reasons.
    if (!launchKey && read.reason !== "record_unavailable" && hasTenure(db, nodeId)) return { status: "unknown", reason: "no_recorded_launch", launchKey };
    return { status: "unknown", reason: read.reason, launchKey };
  }
  try {
    const current = read.occupants.find((o) => o.current);
    if (!current) return { status: "unknown", reason: "no_live_occupant", launchKey };
    // A live seat OpenRig has no launch of on record (adopted or attached, never launched or handed over) has no launch to
    // count from, so its own reports are not a count: its own reason, so the notice can say what is missing.
    if (!launchKey) return { status: "unknown", reason: "no_recorded_launch", launchKey };
    let latest: CompactionObservation | null = null;
    for (const o of current.observations) {
      if (o.provenance === "own" && (!latest || parseSqliteUtcMs(o.observedAt) >= parseSqliteUtcMs(latest.observedAt))) latest = o;
    }
    // A newer compaction whose ownership is unclear (a helper session may have replaced the seat's recorded id) could be the
    // seat's own latest: the older own floor must not stand for it. A foreign report is another seat's and does not count here.
    const newerUnresolved = latest !== null && current.observations.some((o) => o.provenance === "unresolved" && parseSqliteUtcMs(o.observedAt) > parseSqliteUtcMs(latest!.observedAt));
    const floor: Extract<CompactionCondition, { status: "known" }>["floor"] = !latest ? { status: "unknown", reason: "no_own_compaction_yet" }
      : newerUnresolved ? { status: "unknown", reason: "newer_unresolved" }
      : latest.tokensAfter === null || (latest.afterAt !== null && !(parseSqliteUtcMs(latest.afterAt) >= parseSqliteUtcMs(latest.observedAt))) ? { status: "unknown", reason: "after_not_settled" }
      : { status: "known", tokens: latest.tokensAfter, compactionAt: latest.observedAt, afterAt: latest.afterAt, afterBasis: latest.afterBasis };
    return { status: "known", launchKey, occupantGeneration: current.occupantGeneration!, count: current.count, unresolvedCount: current.unresolvedCount,
      foreignCount: current.foreignCount, asOfSeq: read.reader === "claude_session_start_compact" ? compactCaches.get(db)?.get(nodeId)?.lastSeq ?? null : null,
      lastReportAt: latest?.observedAt ?? null, ...(read.lowerBound ? { lowerBound: read.lowerBound } : {}), floor };
  } catch { return { status: "unknown", reason: "record_unavailable", launchKey }; }
}
