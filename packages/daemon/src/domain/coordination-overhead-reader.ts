// Coordination overhead for a rig, from the native transcripts Core already records for each seat.
//
// A read stays a read: nothing here writes. Each seat's native sessions come from Core's own session rows
// (native-session-history.ts); their record files are located the way the native-sessions list locates them. Files are
// read incrementally (only bytes appended since the last read), so a live view can refresh every few seconds.
// Only counts, kinds and timestamps are kept (coordination-overhead.ts); no transcript text is stored or served.
//
// Honesty rails: a seat whose transcript can't be found or read is `unknown` with its reason, never 0%. A seat with no
// model calls in the window is `no_calls`. Codex seats are measured with the same rules but flagged `rough`: the method's
// per-call accuracy on Codex rollouts is lower than on Claude transcripts.
import type Database from "better-sqlite3";
import fs from "node:fs";
import { nativeSessionsForNode, nativeSessionRecord } from "./native-session-history.js";
import {
  createClaudeTranscriptParser, createCodexRolloutParser, emptyTally, mergeTallies, sharesOf, tallyTurns,
  type OverheadShares, type OverheadTally, type OverheadTurn, type TranscriptParser,
} from "./coordination-overhead.js";

export type OverheadRuntime = "claude-code" | "codex";
export type SeatOverheadStatus = "measured" | "no_calls" | "unknown";
export type SeatOverheadUnknownReason =
  | "runtime_not_measured"     // a runtime whose transcripts this method doesn't read (terminal, pi, omp, ...)
  | "no_transcript_recorded"   // no transcript on disk for the window yet (a seat that hasn't taken a prompt; Claude saves on the first)
  | "transcript_unreadable";   // a record Core knows of couldn't be found or read

export interface SeatOverhead {
  nodeId: string;
  logicalId: string;
  sessionName: string | null;
  runtime: string | null;
  status: SeatOverheadStatus;
  reason: SeatOverheadUnknownReason | null;
  /** Codex: same rules, lower per-call accuracy. */
  rough: boolean;
  transcripts: { read: number; unreadable: number };
  tally: OverheadTally | null;
  shares: OverheadShares | null;
  /** When buckets were asked for: this seat's calls and cost by class in each of the team's buckets (a strip of what it spent its
   *  time on). Null for a seat that wasn't measured. */
  series: Array<{ calls: number; cost: Record<"P" | "C" | "O" | "H", number> }> | null;
}

export interface RigOverhead {
  rig: { id: string; name: string };
  window: { since: string; until: string | null };
  observedAt: string;
  method: typeof OVERHEAD_METHOD;
  team: { tally: OverheadTally; shares: OverheadShares | null; seatsMeasured: number; seatsRough: number };
  /** The team's share over time, when buckets were asked for: one entry per bucket, oldest first. */
  series: Array<{ from: string; until: string; calls: number; shares: OverheadShares | null }> | null;
  seats: SeatOverhead[];
  coverage: { seats: number; measured: number; noCalls: number; unknown: number };
}

export const OVERHEAD_METHOD = Object.freeze({
  id: "coordination-overhead/v1",
  headline: "(C + O) / (P + C + O + H)",
  unit: "one model call",
  weight: "input + 1.25 x cache write (5 min) + 2 x cache write (1 h) + 0.1 x cache read + 5 x output",
  classes: Object.freeze({
    P: "production: changing files or code, building, testing, committing, deploying, delegating to a sub-agent",
    C: "coordination: sending messages, writing or reading the queue, reading other seats' state, replying to an agent",
    O: "orientation: re-reading identity, role, context or skills; restoring after compaction or restart",
    H: "human dialogue: talking with a person, with no production or agent coordination",
  }),
  carry: "calls that only read, wait or think take the class of the next action in their turn, else the previous one, else what started the turn",
  limits: Object.freeze([
    "Sub-agent runs inside a seat are not in its transcript, so their spend is on neither side.",
    "Codex seats use the same rules with lower per-call accuracy; read their numbers as rough.",
    "It measures cost, not usefulness: coordination that prevents rework still counts as coordination.",
  ]),
});

// ---------------------------------------------------------------- incremental transcript cache

interface CachedFile { runtime: OverheadRuntime; ino: number; offset: number; rest: Buffer; parser: TranscriptParser; usedAt: number }

const CHUNK = 1 << 20;

/** Keeps a parser per transcript file and feeds it only what was appended since the last read. */
export class TranscriptTurnCache {
  private files = new Map<string, CachedFile>();
  constructor(private readonly maxFiles = 256, private readonly fsImpl: Pick<typeof fs, "openSync" | "fstatSync" | "readSync" | "closeSync"> = fs) {}

  /** The turns of one transcript as of now, or why they couldn't be read. */
  read(path: string, runtime: OverheadRuntime): { ok: true; turns: readonly OverheadTurn[] } | { ok: false } {
    let fd: number | null = null;
    try {
      fd = this.fsImpl.openSync(path, "r");
      const st = this.fsImpl.fstatSync(fd);
      if (!st.isFile()) return { ok: false };
      let f = this.files.get(path);
      // A different file at the path, or one that shrank, is read again from the start.
      if (!f || f.runtime !== runtime || f.ino !== st.ino || st.size < f.offset) {
        f = { runtime, ino: st.ino, offset: 0, rest: Buffer.alloc(0), parser: runtime === "codex" ? createCodexRolloutParser() : createClaudeTranscriptParser(), usedAt: 0 };
        this.files.set(path, f);
      }
      const buf = Buffer.alloc(CHUNK);
      while (f.offset < st.size) {
        const n = this.fsImpl.readSync(fd, buf, 0, Math.min(CHUNK, st.size - f.offset), f.offset);
        if (n <= 0) break;
        f.offset += n;
        let data = f.rest.length ? Buffer.concat([f.rest, buf.subarray(0, n)]) : Buffer.from(buf.subarray(0, n));
        let nl: number;
        while ((nl = data.indexOf(0x0a)) >= 0) {
          const line = data.subarray(0, nl).toString("utf8");
          if (line) f.parser.feed(line);
          data = data.subarray(nl + 1);
        }
        // A last line still being written waits for its newline.
        f.rest = Buffer.from(data);
      }
      f.usedAt = Date.now();
      this.evict();
      return { ok: true, turns: f.parser.turns };
    } catch {
      return { ok: false };
    } finally {
      if (fd !== null) try { this.fsImpl.closeSync(fd); } catch { /* already closed */ }
    }
  }

  private evict() {
    if (this.files.size <= this.maxFiles) return;
    const oldest = [...this.files.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt).slice(0, this.files.size - this.maxFiles);
    for (const [p] of oldest) this.files.delete(p);
  }
}

// ---------------------------------------------------------------- which files belong to a seat's window

/** Core's own timestamps ("YYYY-MM-DD HH:MM:SS", UTC) as ISO, so they compare with transcript times. */
export function coreTimeToIso(t: string): string {
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(t)) return t.replace(" ", "T") + "Z";
  return t;
}

/** unreadable: records Core couldn't look for or read (an error); absent: records the filesystem says aren't there (not saved yet). */
export interface SeatTranscripts { sources: Array<{ path: string; runtime: OverheadRuntime }>; unreadable: number; absent?: number }

/** The native records of one seat's sessions that overlap the window: found where Core's native-sessions list finds them. */
export function seatTranscripts(db: Database.Database, nodeId: string, window: { since: string; until: string | null },
  opts: { env?: NodeJS.ProcessEnv; homedir?: string } = {}): SeatTranscripts {
  const out: SeatTranscripts = { sources: [], unreadable: 0, absent: 0 };
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const res = nativeSessionsForNode(db, nodeId, { limit: 50, cursor, env: opts.env, homedir: opts.homedir });
    if (!res) break;
    for (const entry of res.sessions) {
      if (entry.runtime !== "claude-code" && entry.runtime !== "codex") continue;
      const started = coreTimeToIso(entry.startedAt), ended = entry.endedAt ? coreTimeToIso(entry.endedAt) : null;
      if (window.until && started >= window.until) continue;
      if (ended && ended < window.since) continue;
      const rec = nativeSessionRecord(db, nodeId, entry.id, opts);
      if (!rec || rec.record === null) continue; // no native id recorded for this session yet
      // Claude saves a conversation once it takes a prompt, so a recorded session with no file yet is "not saved", not a failure.
      if (rec.record === "absent") { out.absent = (out.absent ?? 0) + 1; continue; }
      if (rec.record === "unknown") { out.unreadable += 1; continue; }
      if (seen.has(rec.record)) continue;
      seen.add(rec.record);
      out.sources.push({ path: rec.record, runtime: entry.runtime });
    }
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
  }
  // The live Claude session's transcript as its status line last reported it, when the session rows don't name it yet.
  const cur = db.prepare("SELECT transcript_path FROM context_usage WHERE node_id = ?").get(nodeId) as { transcript_path: string | null } | undefined;
  const runtime = (db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(nodeId) as { runtime: string | null } | undefined)?.runtime;
  if (cur?.transcript_path && runtime === "claude-code" && !seen.has(cur.transcript_path)) {
    seen.add(cur.transcript_path);
    out.sources.push({ path: cur.transcript_path, runtime: "claude-code" });
  }
  return out;
}

// ---------------------------------------------------------------- the rig read

export class OverheadInputError extends Error {}

export interface RigOverheadOptions {
  since?: string;
  until?: string;
  /** Split the window into this many equal buckets for the team's share over time (1..96). */
  buckets?: number;
  now?: () => string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  /** Test seam: where a seat's files are. Defaults to seatTranscripts. */
  transcriptsOf?: (nodeId: string, window: { since: string; until: string | null }) => SeatTranscripts;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;

function normalizeBound(name: string, v: string | undefined): string | undefined {
  if (v === undefined || v === "") return undefined;
  if (!ISO_RE.test(v) || !Number.isFinite(Date.parse(v))) throw new OverheadInputError(`invalid ${name} "${v}": use an ISO UTC time like 2026-12-24T12:00:00Z`);
  return new Date(Date.parse(v)).toISOString();
}

/** Coordination overhead for one rig (by id or name), per seat and for the team. Null when there is no such rig. */
export function readRigOverhead(db: Database.Database, rigRef: string, cache: TranscriptTurnCache, opts: RigOverheadOptions = {}): RigOverhead | null {
  // A name means the live team: `rig up` on a stopped team archives the old rig row and makes a new one with the same name, so an
  // archived row is reachable only by its id, and of the unarchived ones the newest wins.
  const rig = db.prepare(`SELECT id, name, created_at FROM rigs WHERE id = ? OR (name = ? AND archived_at IS NULL)
      ORDER BY (id = ?) DESC, created_at DESC, rowid DESC LIMIT 1`)
    .get(rigRef, rigRef, rigRef) as { id: string; name: string; created_at: string } | undefined;
  if (!rig) return null;
  const observedAt = (opts.now ?? (() => new Date().toISOString()))();
  // Default window: since the team started.
  const since = normalizeBound("since", opts.since) ?? new Date(Date.parse(coreTimeToIso(rig.created_at))).toISOString();
  const until = normalizeBound("until", opts.until) ?? null;
  if (until && until <= since) throw new OverheadInputError("until must be after since");
  let buckets: number | null = null;
  if (opts.buckets !== undefined) {
    if (!Number.isInteger(opts.buckets) || opts.buckets < 1 || opts.buckets > 96) throw new OverheadInputError("buckets must be a whole number from 1 to 96");
    buckets = opts.buckets;
  }
  const window = { since, until };
  const transcriptsOf = opts.transcriptsOf ?? ((nodeId: string, w: typeof window) => seatTranscripts(db, nodeId, w, opts));

  const nodes = db.prepare(`SELECT n.id, n.logical_id, n.runtime,
      (SELECT s.session_name FROM sessions s WHERE s.node_id = n.id ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1) AS session_name
    FROM nodes n WHERE n.rig_id = ? ORDER BY n.logical_id`).all(rig.id) as Array<{ id: string; logical_id: string; runtime: string | null; session_name: string | null }>;

  const seats: SeatOverhead[] = [];
  const seatTurns = new Map<string, OverheadTurn[][]>();
  let team = emptyTally(), seatsMeasured = 0, seatsRough = 0;
  for (const n of nodes) {
    const base = { nodeId: n.id, logicalId: n.logical_id, sessionName: n.session_name, runtime: n.runtime, rough: n.runtime === "codex" };
    if (n.runtime !== "claude-code" && n.runtime !== "codex") {
      seats.push({ ...base, status: "unknown", reason: "runtime_not_measured", transcripts: { read: 0, unreadable: 0 }, tally: null, shares: null, series: null });
      continue;
    }
    const found = transcriptsOf(n.id, window);
    let tally = emptyTally(), read = 0, unreadable = found.unreadable;
    for (const src of found.sources) {
      const r = cache.read(src.path, src.runtime);
      if (!r.ok) { unreadable += 1; continue; }
      read += 1;
      tally = tallyTurns(r.turns, { since, until: until ?? undefined }, tally);
      if (!seatTurns.has(n.id)) seatTurns.set(n.id, []);
      seatTurns.get(n.id)!.push(r.turns as OverheadTurn[]);
    }
    const transcripts = { read, unreadable };
    if (read === 0) {
      seats.push({ ...base, status: "unknown", reason: unreadable > 0 ? "transcript_unreadable" : "no_transcript_recorded", transcripts, tally: null, shares: null, series: null });
      continue;
    }
    const shares = sharesOf(tally);
    seats.push({ ...base, status: shares ? "measured" : "no_calls", reason: null, transcripts, tally, shares, series: null });
    if (shares) { team = mergeTallies(team, tally); seatsMeasured += 1; if (base.rough) seatsRough += 1; }
  }

  let series: RigOverhead["series"] = null;
  if (buckets) {
    const lo = Date.parse(since), hi = Date.parse(until ?? observedAt);
    const step = Math.max(1, (hi - lo) / buckets);
    const bounds = Array.from({ length: buckets }, (_, i) => ({ from: new Date(lo + i * step).toISOString(),
      until: new Date(i === buckets - 1 ? hi : lo + (i + 1) * step).toISOString() }));
    const teamBuckets = bounds.map(() => emptyTally());
    for (const seat of seats) {
      const turnsList = seatTurns.get(seat.nodeId);
      if (!turnsList) continue;
      seat.series = bounds.map((b, i) => {
        let t = emptyTally();
        for (const turns of turnsList) t = tallyTurns(turns, { since: b.from, until: b.until }, t);
        teamBuckets[i] = mergeTallies(teamBuckets[i]!, t);
        return { calls: t.calls.P + t.calls.C + t.calls.O + t.calls.H, cost: { ...t.weight.cost } };
      });
    }
    series = bounds.map((b, i) => { const t = teamBuckets[i]!; return { ...b, calls: t.calls.P + t.calls.C + t.calls.O + t.calls.H, shares: sharesOf(t) }; });
  }

  return {
    rig: { id: rig.id, name: rig.name }, window, observedAt, method: OVERHEAD_METHOD,
    team: { tally: team, shares: sharesOf(team), seatsMeasured, seatsRough },
    series, seats,
    coverage: { seats: seats.length, measured: seats.filter((s) => s.status === "measured").length,
      noCalls: seats.filter((s) => s.status === "no_calls").length, unknown: seats.filter((s) => s.status === "unknown").length },
  };
}
