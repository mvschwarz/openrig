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

type Row = { readonly sequence: number; readonly source: Source; readonly at: string; readonly marker: TurnMarker; readonly episode: number | null };
type Report = Omit<Row, "episode" | "source"> & {
  readonly source: Exclude<Source, "pi-usage">;
  readonly nodeId: string;
  readonly generation: string;
  readonly reporterId?: string;
};

export function recordTurnResult(db: Database.Database, report: Report): void {
  const { nodeId, generation, sequence: reporterSequence, source, at, marker, reporterId = "" } = report;
  db.transaction(() => {
    const previous = db.prepare(`SELECT sequence, episode, reporter_id AS reporterId, reporter_sequence AS reporterSequence,
      observed_at AS at FROM seat_turn_results WHERE node_id = ? AND generation = ?
      ORDER BY sequence DESC LIMIT 1`).get(nodeId, generation) as
      (Pick<Row, "sequence" | "episode" | "at"> & { reporterId: string; reporterSequence: number }) | undefined;
    const outcome = classifyStopReason(marker);
    if (!outcome) return;
    if (previous?.reporterId === reporterId && reporterSequence <= previous.reporterSequence) return;
    if (previous && previous.reporterId !== reporterId && (at < previous.at || db.prepare(`SELECT 1 FROM seat_turn_results
      WHERE node_id = ? AND generation = ? AND reporter_id = ?`).get(nodeId, generation, reporterId))) return;
    // Keep episode keys monotonic across reporters, including ones from before the migration.
    const sequence = Math.max((previous?.sequence ?? 0) + 1, reporterSequence);
    const episode = outcome === "succeeded" ? null : previous?.episode ?? (outcome === "failed" ? sequence : null);
    db.prepare(`INSERT INTO seat_turn_results VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(nodeId, generation, sequence, source, at, marker, episode, reporterId, reporterSequence);
    db.prepare(`DELETE FROM seat_turn_results WHERE node_id = ? AND (generation <> ? OR sequence < COALESCE((
      SELECT sequence FROM seat_turn_results WHERE node_id = ? AND generation = ? ORDER BY sequence DESC LIMIT 1 OFFSET ?), 0))`)
      .run(nodeId, generation, nodeId, generation, LIMIT - 1);
    // The notice obligation is recorded by the reconciliation that reads this same projection, so
    // a live retry stays retrying and both sources key ONE episode (see turn-failure-notice.ts).
  })();
}

export function parseTurnResult(body: Record<string, unknown>, source: Report["source"]) {
  const { generation, sequence, occurredAt, turnMarker: marker, runId, reporterId } = body;
  if (typeof generation !== "string" || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 1
    || typeof occurredAt !== "string" || !Number.isFinite(Date.parse(occurredAt))) return null;
  if (marker !== "stop" && marker !== "error" && marker !== "aborted" && marker !== "length"
    && marker !== "retry" && marker !== "process-error") return null;
  const reporter = typeof runId === "string" ? runId : typeof reporterId === "string" ? reporterId : undefined;
  return { generation, sequence, source, at: new Date(occurredAt).toISOString(), marker, reporterId: reporter } satisfies Omit<Report, "nodeId">;
}

export function readTurnResults(db: Database.Database, nodeId: string, generation: string | null, piBootAt?: string) {
  let rows: Row[] = [];
  if (generation) {
    rows = db.prepare(`SELECT sequence, source, observed_at AS at, marker, episode FROM seat_turn_results
      WHERE node_id = ? AND generation = ? ORDER BY sequence DESC LIMIT ?`).all(nodeId, generation, LIMIT) as Row[];
    if (piBootAt && hasPiUsageEntriesTable(db)) {
      const usage = db.prepare(`SELECT -id AS sequence, 'pi-usage' AS source, entry_timestamp AS at, stop_reason AS marker, NULL AS episode
        FROM pi_usage_entries WHERE node_id = ? AND occupant_generation = ? AND origin = 'own' AND kind = 'assistant'
        AND seat_session = (SELECT session_name FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1)
        AND entry_timestamp > strftime('%Y-%m-%dT%H:%M:%fZ', ?) AND stop_reason IN ('stop', 'error', 'length', 'aborted')
        ORDER BY entry_timestamp DESC, id DESC LIMIT ?`).all(nodeId, generation, nodeId, piBootAt, LIMIT) as Row[];
      const ordered = [...rows, ...usage].sort((a, b) => b.at.localeCompare(a.at));
      // An assistant error alone cannot settle a retry. The native reporter can.
      rows = ordered.filter((row, i) => row.source !== "pi-usage" || row.marker !== "error"
        || (ordered.slice(i + 1).find(r => r.source !== "pi-usage" || r.marker === "stop")?.marker !== "retry"
          && ordered.slice(0, i).reverse().find(r => r.source !== "pi-usage" || r.marker === "stop")?.marker !== "retry"));
    }
  }
  let episode: number | null = null;
  for (const row of [...rows].reverse()) {
    const outcome = classifyStopReason(row.marker);
    if (outcome === "succeeded") episode = null;
    else if (outcome === "failed") episode ??= row.episode ?? row.sequence;
    else if (row.episode !== null && row === rows.at(-1)) episode = row.episode;
  }
  rows = rows.slice(0, LIMIT);
  const reported = rows.flatMap(({ source, at, marker }) => {
    const outcome = classifyStopReason(marker);
    return outcome ? [{ outcome, source, at, marker }] : [];
  });
  // One turn can be reported by both the live reporter and Pi's usage entries: they share the
  // turn's timestamp and marker. Keep the live record and drop the usage duplicate, so a turn
  // counts once; two records from the SAME source at the same instant still count separately.
  const liveTurnKeys = new Set(reported.filter(attempt => attempt.source !== "pi-usage")
    .map(attempt => `${attempt.at}\u0000${attempt.marker}`));
  const attempts = reported.filter(attempt => attempt.source !== "pi-usage"
    || !liveTurnKeys.has(`${attempt.at}\u0000${attempt.marker}`));
  const latest = attempts[0];
  const counts = { failed: 0, succeeded: 0, stopped: 0 };
  for (const { outcome } of attempts) counts[outcome === "retrying" ? "failed" : outcome]++;
  return {
    state: latest?.outcome ?? "no-sample" as const,
    source: latest?.source ?? null,
    observedAt: latest?.at ?? null,
    episode,
    counts,
    history: { sampled: attempts.length, limit: LIMIT, oldestAt: attempts.at(-1)?.at ?? null },
    attempts,
    failureNotices: readFailureNotices(db, nodeId),
  };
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
    seats: seats.slice(0, scope.limit).map(seat => ({ ...seat, turnResults: currentTurnResults(registry, seat) })) };
}

export type HealthTurnResults = ReturnType<typeof turnResultsForHealth>;

export function currentTurnResults(registry: SessionRegistry, seat: { nodeId: string; runtime: string | null }): RecentTurnResults {
  const { db } = registry;
  const { nodeId, runtime } = seat;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'seat_turn_results'").get()) return readTurnResults(db, nodeId, null);
  const latest = db.prepare("SELECT generation FROM seat_turn_results WHERE node_id = ? LIMIT 1").get(nodeId) as { generation: string } | undefined;
  const current = runtime === "pi" ? registry.currentOccupantTenure(nodeId) : null;
  if (latest && registry.isOccupantContinuedByAdoption(nodeId, latest.generation)) return readTurnResults(db, nodeId, latest.generation, current?.bootAt);
  if (runtime !== "pi") return readTurnResults(db, nodeId, null);
  return readTurnResults(db, nodeId, current?.generationUuid ?? null, current?.bootAt);
}
