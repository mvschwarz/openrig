import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { hasPiUsageEntriesTable } from "./pi-usage-entries-store.js";
import type { TurnMarker } from "../adapters/pi-turn-results.js";
import type { SessionRegistry } from "./session-registry.js";
import { resolveEscalationOwnerOfNode } from "./escalation-owner.js";
import { noticeReasonForOutcome, type NoticeReason } from "./turn-failure-notice.js";

const LIMIT = 32;
type Source = "pi-rpc" | "omp-rpc" | "omp-extension" | "pi-usage";
type Outcome = "succeeded" | "failed" | "stopped" | "retrying";

export function classifyStopReason(value: unknown): Outcome | null {
  switch (value) {
    case "stop": return "succeeded";
    case "error": case "process-error": return "failed";
    case "aborted": case "length": return "stopped";
    case "retry": return "retrying";
    default: return null;
  }
}

type Row = { readonly sequence: number; readonly source: Source; readonly at: string; readonly marker: TurnMarker;
  readonly episode: number | null; readonly entryId: string | null };
type Report = Omit<Row, "episode" | "source" | "entryId"> & {
  readonly source: Exclude<Source, "pi-usage">;
  readonly nodeId: string;
  readonly generation: string;
  readonly reporterId?: string;
  readonly entryId?: string;
};

/**
 * A failure episode's identity. Pi's usage entry for a turn keeps the id of the assistant message entry the
 * live report names (the two sources' observation times differ), so the entry id is the only stable join:
 * hashing it into the integer episode key lets the live notice and a later usage reconcile converge on the
 * SAME episode. A turn with no entry id keeps the sequence-based key it always had.
 */
function episodeKey(nodeId: string, generation: string, entryId: string): number {
  return createHash("sha256").update(`${nodeId}\u0000${generation}\u0000${entryId}`).digest().readUIntBE(0, 6);
}

function rowEpisodeKey(row: Row, nodeId: string, generation: string | null): number {
  return row.entryId ? episodeKey(nodeId, generation ?? "", row.entryId) : row.episode ?? row.sequence;
}

/**
 * The episode key one failed row of the window carries. Live rows carry the episode recordTurnResult
 * stored — a failure continues the episode the run's first failure opened, so every row of the run holds
 * the SAME key — and the read reuses it instead of recomputing a key from whichever rows the window still
 * shows: evicting the run's first failure leaves the key unchanged. A row with nothing stored (a legacy
 * live row, or a usage-only one, which has no live path) falls back to its own identity.
 */
function episodeKeyOfRow(ordered: Row[], index: number, nodeId: string, generation: string | null): number {
  const row = ordered[index]!;
  if (row.source !== "pi-usage") return row.episode ?? rowEpisodeKey(row, nodeId, generation);
  // A usage-only failure joins the open live episode of its run: the stored episode of the next live row
  //  before any success — the run is the same one, so a usage row stamped before the run's first live
  //  failure ADOPTS that key instead of moving it. A run no live row in the window ever reported keys
  //  off the usage row's own entry id (the hash the live path would store for that turn), else its row id.
  for (let j = index + 1; j < ordered.length; j++) {
    const next = ordered[j]!;
    if (classifyStopReason(next.marker) === "succeeded") break;
    if (next.source !== "pi-usage" && next.episode !== null) return next.episode;
  }
  return rowEpisodeKey(row, nodeId, generation);
}

/** The first successful turn Pi's usage entries show after `after`: a success seen only by usage
 *  ends the episode exactly like a live one, so the next live failure must open a fresh key instead
 *  of continuing the stored one across it. The write makes the same call for a success that arrives
 *  after the later failure was already stored; the read re-keys what the write never saw.
 */
function usageSuccessSince(db: Database.Database, nodeId: string, generation: string, after: string): string | null {
  if (!hasPiUsageEntriesTable(db)) return null;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sessions'").get()) return null;
  return (db.prepare(`SELECT entry_timestamp AS at FROM pi_usage_entries WHERE node_id = ? AND occupant_generation = ?
    AND origin = 'own' AND kind = 'assistant'
    AND seat_session = (SELECT session_name FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1)
    AND entry_timestamp > ? AND stop_reason = 'stop' ORDER BY entry_timestamp LIMIT 1`)
    .get(nodeId, generation, nodeId, after) as { at: string } | undefined)?.at ?? null;
}

/** The stored row that opened an episode: its observed time is where the write starts looking for a
 *  usage-only success, so a success sandwiched between the run's failures is found even after the
 *  failures on both sides of it were stored. */
function episodeStartAt(db: Database.Database, nodeId: string, generation: string, episode: number): string | null {
  return (db.prepare(`SELECT observed_at AS at FROM seat_turn_results WHERE node_id = ? AND generation = ?
    AND episode = ? ORDER BY sequence ASC LIMIT 1`).get(nodeId, generation, episode) as { at: string } | undefined)?.at ?? null;
}

/** The episode a failed report continues, or the fresh key that splits the run instead: the write
 *  side of the split a usage-only success makes. When the stored episode runs across such a success
 *  (it arrived after these failures were stored), the rows after it are re-keyed onto the identity
 *  of their first failure — the same key the read derives for it — so the episode keeps ONE stable
 *  id after the display window has evicted that row. */
function episodeToContinue(db: Database.Database, nodeId: string, generation: string,
  previous: { episode: number | null; at: string } | undefined, entryId: string | undefined, sequence: number): number {
  const fresh = entryId ? episodeKey(nodeId, generation, entryId) : sequence;
  if (previous?.episode == null) return fresh;
  const successAt = usageSuccessSince(db, nodeId, generation,
    episodeStartAt(db, nodeId, generation, previous.episode) ?? previous.at);
  if (successAt === null) return previous.episode;
  const split = db.prepare(`SELECT sequence, entry_id AS entryId FROM seat_turn_results WHERE node_id = ?
    AND generation = ? AND episode = ? AND observed_at > ? ORDER BY sequence ASC LIMIT 1`)
    .get(nodeId, generation, previous.episode, successAt) as { sequence: number; entryId: string | null } | undefined;
  const episode = split ? (split.entryId ? episodeKey(nodeId, generation, split.entryId) : split.sequence) : fresh;
  db.prepare(`UPDATE seat_turn_results SET episode = ? WHERE node_id = ? AND generation = ? AND episode = ?
    AND observed_at > ?`).run(episode, nodeId, generation, previous.episode, successAt);
  return episode;
}

/** Store one report the daemon never received — its post failed and the reporter's backlog held
 *  it — retried after a newer report from the same reporter arrived: as history below that
 *  reporter's next-newer row, so the newer state stays the current one, its failure still noticed.
 *  A recovered failure of a run the newer rows already keyed joins that episode. Too old for the
 *  display window it stays dropped as before: the window is the disclosed limit. */
function storeRecoveredReport(db: Database.Database, report: Report & { readonly reporterId: string; readonly outcome: Outcome }): void {
  const { nodeId, generation, reporterId, sequence: reporterSequence, source, at, marker, outcome, entryId } = report;
  const next = db.prepare(`SELECT sequence, episode, observed_at AS at FROM seat_turn_results WHERE node_id = ? AND generation = ?
    AND reporter_id = ? AND reporter_sequence > ? ORDER BY sequence ASC LIMIT 1`)
    .get(nodeId, generation, reporterId, reporterSequence) as Pick<Row, "sequence" | "episode" | "at"> | undefined;
  if (!next) return;
  if ((db.prepare(`SELECT COUNT(*) AS count FROM seat_turn_results WHERE node_id = ? AND generation = ?
    AND sequence > ?`).get(nodeId, generation, next.sequence) as { count: number }).count >= LIMIT) return;
  // The newer same-reporter row the recovery lands under: a failed row of the same run carries
  // the episode that run already opened, and the recovered failure joins it.
  const successAt = next.episode === null ? null : usageSuccessSince(db, nodeId, generation, at);
  const separatedBySuccess = successAt !== null && successAt < next.at;
  // Slide the rows from the insertion slot up one place, without reordering them: negate first,
  // then flip back — the (node, generation, sequence) key stays unique throughout.
  db.prepare(`UPDATE seat_turn_results SET sequence = -sequence WHERE node_id = ? AND generation = ? AND sequence >= ?`)
    .run(nodeId, generation, next.sequence);
  db.prepare(`UPDATE seat_turn_results SET sequence = 1 - sequence WHERE node_id = ? AND generation = ? AND sequence < 0`)
    .run(nodeId, generation);
  const below = db.prepare(`SELECT episode, observed_at AS at FROM seat_turn_results WHERE node_id = ? AND generation = ?
    AND sequence < ? ORDER BY sequence DESC LIMIT 1`).get(nodeId, generation, next.sequence) as
    { episode: number | null; at: string } | undefined;
  const episode = next.episode !== null && !separatedBySuccess ? next.episode
    : outcome === "succeeded" ? null
    : outcome === "failed"
      ? below?.episode != null && !usageSuccessSince(db, nodeId, generation, below.at)
        ? below.episode
        : entryId ? episodeKey(nodeId, generation, entryId) : next.sequence
    : below?.episode ?? null;
  db.prepare(`INSERT INTO seat_turn_results (node_id, generation, sequence, source, observed_at, marker, episode,
    reporter_id, reporter_sequence, entry_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(nodeId, generation, next.sequence, source, at, marker, episode, reporterId, reporterSequence, entryId ?? null);
  db.prepare(`DELETE FROM seat_turn_results WHERE node_id = ? AND (generation <> ? OR sequence < COALESCE((
    SELECT sequence FROM seat_turn_results WHERE node_id = ? AND generation = ? ORDER BY sequence DESC LIMIT 1 OFFSET ?), 0))`)
    .run(nodeId, generation, nodeId, generation, LIMIT - 1);
}

export function recordTurnResult(db: Database.Database, report: Report): void {
  const { nodeId, generation, sequence: reporterSequence, source, at, marker, reporterId = "", entryId } = report;
  db.transaction(() => {
    const previous = db.prepare(`SELECT sequence, episode, reporter_id AS reporterId, reporter_sequence AS reporterSequence,
      observed_at AS at FROM seat_turn_results WHERE node_id = ? AND generation = ?
      ORDER BY sequence DESC LIMIT 1`).get(nodeId, generation) as
      (Pick<Row, "sequence" | "episode" | "at"> & { reporterId: string; reporterSequence: number }) | undefined;
    const outcome = classifyStopReason(marker);
    if (!outcome) return;
    // The same event, delivered again (an idempotent retry of a report already stored): drop it.
    // A lower sequence from the same reporter is NOT that — it is a report the daemon never
    // received, retried after a newer one arrived — and is stored as history, not dropped.
    if (db.prepare(`SELECT 1 FROM seat_turn_results WHERE node_id = ? AND generation = ?
      AND reporter_id = ? AND reporter_sequence = ?`).get(nodeId, generation, reporterId, reporterSequence)) return;
    if (previous?.reporterId === reporterId && reporterSequence < previous.reporterSequence) {
      storeRecoveredReport(db, { ...report, reporterId, outcome });
      return;
    }
    if (previous && previous.reporterId !== reporterId && (at < previous.at || db.prepare(`SELECT 1 FROM seat_turn_results
      WHERE node_id = ? AND generation = ? AND reporter_id = ?`).get(nodeId, generation, reporterId))) return;
    // Keep episode keys monotonic across reporters, including ones from before the migration.
    const sequence = Math.max((previous?.sequence ?? 0) + 1, reporterSequence);
    // One episode ends only at a successful turn, whichever source observed it — consecutive failed
    //  turns are one notice — and an entry id keys it by the turn's real identity. A success Pi's
    //  usage entries saw but no live report carried also ends the run's episode, so a failure after
    //  it opens a fresh key instead of continuing the stored one across that success (see
    //  episodeToContinue). A row with no id keeps the sequence-based continuation it always had.
    const episode = outcome === "succeeded" ? null
      : outcome === "failed" ? episodeToContinue(db, nodeId, generation, previous, entryId, sequence)
      : previous?.episode ?? null;
    db.prepare(`INSERT INTO seat_turn_results (node_id, generation, sequence, source, observed_at, marker, episode,
      reporter_id, reporter_sequence, entry_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(nodeId, generation, sequence, source, at, marker, episode, reporterId, reporterSequence, entryId ?? null);
    db.prepare(`DELETE FROM seat_turn_results WHERE node_id = ? AND (generation <> ? OR sequence < COALESCE((
      SELECT sequence FROM seat_turn_results WHERE node_id = ? AND generation = ? ORDER BY sequence DESC LIMIT 1 OFFSET ?), 0))`)
      .run(nodeId, generation, nodeId, generation, LIMIT - 1);
    // The notice obligation is recorded by the reconciliation that reads this same projection, so
    // a live retry stays retrying and both sources key ONE episode (see turn-failure-notice.ts).
  })();
}

export function parseTurnResult(body: Record<string, unknown>, source: Report["source"]) {
  const { generation, sequence, occurredAt, turnMarker: marker, runId, reporterId, turnEntryId } = body;
  if (typeof generation !== "string" || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 1
    || typeof occurredAt !== "string" || !Number.isFinite(Date.parse(occurredAt))) return null;
  if (marker !== "stop" && marker !== "error" && marker !== "aborted" && marker !== "length"
    && marker !== "retry" && marker !== "process-error") return null;
  if (turnEntryId !== undefined && typeof turnEntryId !== "string") return null;
  const reporter = typeof runId === "string" ? runId : typeof reporterId === "string" ? reporterId : undefined;
  const entryId = typeof turnEntryId === "string" && turnEntryId ? turnEntryId : undefined;
  return { generation, sequence, source, at: new Date(occurredAt).toISOString(), marker, reporterId: reporter,
    ...(entryId ? { entryId } : {}) } satisfies Omit<Report, "nodeId">;
}

export function readTurnResults(db: Database.Database, nodeId: string, generation: string | null, piBootAt?: string) {
  return projectTurnResults(db, nodeId, generation, piBootAt).projection;
}

/** The projection plus the per-episode ledger the notice path reconstructs owed notices from: one
 *  entry per failure EPISODE the window shows — ended by a later success or still open — keyed and
 *  timed by the episode's FIRST failure, so a notice whose write failed stays recoverable even after
 *  the episode has ended. */
export function projectTurnResults(db: Database.Database, nodeId: string, generation: string | null, piBootAt?: string) {
  let rows: Row[] = [];
  if (generation) {
    rows = db.prepare(`SELECT sequence, source, observed_at AS at, marker, episode, entry_id AS entryId
      FROM seat_turn_results WHERE node_id = ? AND generation = ? ORDER BY sequence DESC LIMIT ?`)
      .all(nodeId, generation, LIMIT) as Row[];
    if (piBootAt && hasPiUsageEntriesTable(db)) {
      const usage = db.prepare(`SELECT -id AS sequence, 'pi-usage' AS source, entry_timestamp AS at, stop_reason AS marker,
        NULL AS episode, entry_id AS entryId FROM pi_usage_entries
        WHERE node_id = ? AND occupant_generation = ? AND origin = 'own' AND kind = 'assistant'
        AND seat_session = (SELECT session_name FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1)
        AND entry_timestamp > strftime('%Y-%m-%dT%H:%M:%fZ', ?) AND stop_reason IN ('stop', 'error', 'length', 'aborted')
        ORDER BY entry_timestamp DESC, id DESC LIMIT ?`).all(nodeId, generation, nodeId, piBootAt, LIMIT) as Row[];
      // Interleave the two sources by timestamp, but never re-sort within one source: the live rows
      //  keep the reporter's own sequence order (a reporter whose clock runs backwards must not have
      //  its turns flipped — its later success would read as a failure), and the usage rows keep
      //  Pi's entry order. This runs even when the usage query returns no rows.
      const ordered: Row[] = [];
      let next = 0, nextUsage = 0;
      while (next < rows.length || nextUsage < usage.length) {
        const liveAt = next < rows.length ? rows[next]!.at : null;
        const usageAt = nextUsage < usage.length ? usage[nextUsage]!.at : null;
        const takeLive = usageAt === null || (liveAt !== null && liveAt.localeCompare(usageAt) >= 0);
        ordered.push(takeLive ? rows[next++]! : usage[nextUsage++]!);
      }
      // An assistant error alone cannot settle a retry. The native reporter can.
      rows = ordered.filter((row, i) => row.source !== "pi-usage" || row.marker !== "error"
        || (ordered.slice(i + 1).find(r => r.source !== "pi-usage" || r.marker === "stop")?.marker !== "retry"
          && ordered.slice(0, i).reverse().find(r => r.source !== "pi-usage" || r.marker === "stop")?.marker !== "retry"));
    }
  }
  // One turn can be reported by both the live reporter and Pi's usage entries: they share the ending assistant
  // entry id, never a timestamp. Keep one record per entry id, preferring the live one, so a turn counts once
  // and its episode never depends on arrival order. Records without an id are never merged with each other.
  const keptByEntry = new Map<string, Row>();
  for (const row of rows) {
    if (!row.entryId) continue;
    const existing = keptByEntry.get(row.entryId);
    if (!existing || (existing.source === "pi-usage" && row.source !== "pi-usage")) keptByEntry.set(row.entryId, row);
  }
  rows = rows.filter(row => !row.entryId || keptByEntry.get(row.entryId) === row);
  let episode: number | null = null;
  // A success from EITHER source ends the episode: a live failure stored before a usage-only
  //  success was visible still carries the old key (recordTurnResult never saw the success), so
  //  the first failure AFTER a success opens a fresh key instead of restoring it.
  let afterSuccess = false;
  // The episode the last success closed. The first failure after it re-keys only when its stored
  //  key still IS the closed one — the write never saw that success. A key that differs is the
  //  fresh one the write opened after seeing the success (or the re-key episodeToContinue already
  //  persisted on the row): carried as-is, so the episode keeps ONE id after the window has
  //  evicted the run's first failure.
  let closedEpisode: number | null = null;
  const ordered = [...rows].reverse();
  const failureEpisodes: Array<{ episode: number; at: string }> = [];
  for (const [i, row] of ordered.entries()) {
    const outcome = classifyStopReason(row.marker);
    if (outcome === "succeeded") { closedEpisode = episode ?? closedEpisode; episode = null; afterSuccess = true; }
    // One failure EPISODE ends at a successful turn: every failed turn in the run — each counted
    //  separately, whichever source observed it — shares ONE key, so consecutive failures send one
    //  notice and the live report and a usage reconcile converge on the same key. The key is the
    //  episode recordTurnResult already STORED on the live rows (every failure of the run continues
    //  the episode its first failure opened), carried as-is: it names the whole run, so the 32-row
    //  window evicting the run's first failure cannot re-key the episode. A usage-only row has
    //  nothing stored: it joins the open live episode of its run, so its arrival cannot move the
    //  key either; a run no live row ever reported keys off the usage row's own identity.
    else if (outcome === "failed") {
      const stored = episodeKeyOfRow(ordered, i, nodeId, generation);
      // The fresh key after a success is the one recordTurnResult WOULD have stored had it seen
      //  the success: this row's own entry id, else its sequence.
      const key: number = afterSuccess && stored === closedEpisode
        ? (row.entryId ? episodeKey(nodeId, generation ?? "", row.entryId) : row.sequence)
        : (episode ?? stored);
      if (episode !== key) failureEpisodes.push({ episode: key, at: row.at });
      episode = key;
      afterSuccess = false;
    }
    else if (row.episode !== null && row === rows.at(-1)) episode = row.episode;
  }
  rows = rows.slice(0, LIMIT);
  const reported = rows.flatMap(({ source, at, marker, entryId }) => {
    const outcome = classifyStopReason(marker);
    return outcome ? [{ outcome, source, at, marker, entryId }] : [];
  });
  const attempts = reported.map(({ entryId: _entryId, ...attempt }) => attempt);
  const latest = attempts[0];
  const counts = { failed: 0, succeeded: 0, stopped: 0 };
  for (const { outcome } of attempts) counts[outcome === "retrying" ? "failed" : outcome]++;
  const projection = {
    state: latest?.outcome ?? "no-sample" as const,
    source: latest?.source ?? null,
    observedAt: latest?.at ?? null,
    episode,
    counts,
    history: { sampled: attempts.length, limit: LIMIT, oldestAt: attempts.at(-1)?.at ?? null },
    attempts,
    failureNotices: readFailureNotices(db, nodeId),
  };
  return { projection, failureEpisodes };
}

/** The projection `rig ps` and `rig health` render for one seat. */
export type RecentTurnResults = ReturnType<typeof readTurnResults>;

type NoticeRow = { readonly error: string | null };

function readFailureNotices(db: Database.Database, nodeId: string): { owed: number; reasons: NoticeReason[] } {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'seat_turn_failure_notices_pending'").get()) {
    return { owed: 0, reasons: [] };
  }
  const hasError = (db.prepare("PRAGMA table_info(seat_turn_failure_notices_pending)").all() as Array<{ name: string }>)
    .some(column => column.name === "delivery_error");
  const rows = db.prepare(`SELECT ${hasError ? "delivery_error" : "NULL"} AS error
    FROM seat_turn_failure_notices_pending WHERE node_id = ?`).all(nodeId) as NoticeRow[];
  const reasons = new Set<NoticeReason>();
  for (const row of rows) if (row.error) reasons.add(row.error as NoticeReason);
  if (rows.some(row => !row.error)) reasons.add(pendingNoticeReason(db, nodeId));
  return { owed: rows.length, reasons: [...reasons] };
}

function pendingNoticeReason(db: Database.Database, nodeId: string): NoticeReason {
  try {
    const seat = db.prepare("SELECT session_name AS sessionName FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId) as { sessionName: string } | undefined;
    if (!seat) return "no escalation owner";
    const route = resolveEscalationOwnerOfNode(db, nodeId, seat.sessionName);
    if (route.owner && route.owner !== seat.sessionName && (route.outcome === "parent" || route.outcome === "routed")) {
      return "delivery pending";
    }
    return noticeReasonForOutcome(route, seat.sessionName);
  } catch {
    // A minimal store without the topology tables cannot say why; keep the count honest.
    return "delivery pending";
  }
}

// A "mission"/"slice" scope has no seat list here; the route only asks for instance, rig and seat.
export function turnResultSeats(registry: SessionRegistry, scope: { type?: string; id?: string; home?: string; limit: number }) {
  const { db } = registry;
  if (scope.type === "instance" && scope.id !== undefined && scope.id !== (scope.home ?? null)) return [];
  const rows = db.prepare(`SELECT n.id AS nodeId, n.runtime, n.logical_id AS logicalId, r.name AS rigName,
      s.session_name AS sessionName FROM nodes n JOIN rigs r ON r.id = n.rig_id
      LEFT JOIN sessions s ON s.id = (SELECT id FROM sessions WHERE node_id = n.id ORDER BY id DESC LIMIT 1)
      WHERE r.archived_at IS NULL AND (n.runtime IN ('pi', 'omp', 'omp-tui') OR EXISTS (
        SELECT 1 FROM seat_turn_results WHERE node_id = n.id
      )) AND (? IS NULL OR n.id = ?) AND (? IS NULL OR n.rig_id = ?)
      ORDER BY r.name, n.logical_id, n.id LIMIT ?`);
  const seatId = scope.type === "seat" ? scope.id ?? null : null;
  const rigId = scope.type === "rig" ? scope.id ?? null : null;
  return rows.all(seatId, seatId, rigId, rigId, scope.limit + 1) as Array<{
    nodeId: string; runtime: string | null; logicalId: string; rigName: string; sessionName: string | null;
  }>;
}

export function turnResultsForHealth(registry: SessionRegistry, scope: { type?: string; id?: string; home?: string; limit: number }) {
  const seats = turnResultSeats(registry, scope);
  return { limit: scope.limit, truncated: seats.length > scope.limit,
    seats: seats.slice(0, scope.limit).map(seat => ({ ...seat, turnResults: currentTurnResults(registry.db, seat) })) };
}

export type HealthTurnResults = ReturnType<typeof turnResultsForHealth>;

type TenureRow = { readonly generationUuid: string; readonly bootAt: string | null };

function latestTenure(db: Database.Database, nodeId: string): TenureRow | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'occupant_tenures'").get()) return null;
  return (db.prepare(`SELECT generation_uuid AS generationUuid, boot_at AS bootAt FROM occupant_tenures
    WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1`).get(nodeId) as TenureRow | undefined) ?? null;
}

function continuedByAdoption(db: Database.Database, nodeId: string, generation: string): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'occupant_tenures'").get()) return false;
  return Boolean(db.prepare(`SELECT 1 FROM occupant_tenures e WHERE e.node_id = ? AND e.generation_uuid = ? AND NOT EXISTS (
    SELECT 1 FROM occupant_tenures l WHERE l.node_id = e.node_id AND l.generation_ordinal > e.generation_ordinal
      AND l.kind <> 'adopt') LIMIT 1`).get(nodeId, generation));
}

/** The generation and Pi boot-time BOTH the health read (currentTurnResults) and the failure-notice
 * path (recordFailureObligation) read for one seat: after an adoption the continuing generation is
 * the one the stored reports carry — not the adopting tenure's — so a failure the health read shows
 * always has the notice path looking at the SAME window. The live seat's tenure wins; a store that
 * only kept the reports still names its generation (continued by adoption, else none). */
export function currentTurnResultsWindow(db: Database.Database, nodeId: string, runtime: string | null):
  { generation: string | null; bootAt: string | null } {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'seat_turn_results'").get()) return { generation: null, bootAt: null };
  const latest = db.prepare("SELECT generation FROM seat_turn_results WHERE node_id = ? LIMIT 1").get(nodeId) as { generation: string } | undefined;
  const current = runtime === "pi" ? latestTenure(db, nodeId) : null;
  if (latest && continuedByAdoption(db, nodeId, latest.generation)) {
    return { generation: latest.generation, bootAt: current?.bootAt ?? null };
  }
  if (runtime !== "pi") return { generation: null, bootAt: null };
  return { generation: current?.generationUuid ?? null, bootAt: current?.bootAt ?? null };
}

/** The db handle is all this read needs: the nodes route already holds one (createApp guarantees it is the
 * registry's own), and partial test apps mount nodesRoutes without a session registry at all. */
export function currentTurnResults(db: Database.Database, seat: { nodeId: string; runtime: string | null }): RecentTurnResults {
  const { generation, bootAt } = currentTurnResultsWindow(db, seat.nodeId, seat.runtime);
  return readTurnResults(db, seat.nodeId, generation, bootAt ?? undefined);
}
