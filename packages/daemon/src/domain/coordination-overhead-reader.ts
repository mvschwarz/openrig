// Coordination overhead for a rig, from the native transcripts Core already records for each seat.
//
// A read stays a read: nothing here writes. Each seat's native sessions come from Core's own session rows
// (native-session-history.ts); their record files are located the way the native-sessions list locates them. Files are
// read incrementally (only bytes appended since the last read), so a live view can refresh every few seconds.
// Only counts, kinds and timestamps are kept (coordination-overhead.ts); no transcript text is stored or served. The one
// exception is in memory only: a file's last line, while it has no newline yet, waits in the cache until it's complete.
//
// Honesty rails: a seat whose transcript can't be found or read is `unknown` with its reason, never 0%. A seat with no
// model calls in the window is `no_calls`. Codex seats are measured with the same rules but flagged `rough`: the method's
// per-call accuracy on Codex rollouts is lower than on Claude transcripts.
import type Database from "better-sqlite3";
import fs from "node:fs";
import { nativeSessionsForNode, nativeSessionRecord } from "./native-session-history.js";
import { contextSampleOwnership } from "./context-sample-ownership.js";
import { nativeIdFromLine } from "./native-record-identity.js";
import {
  createClaudeTranscriptParser, createCodexRolloutParser, createPiTranscriptParser, emptyTally, mergeTallies, ms, sharesOf, tallyTurns,
  type OverheadShares, type OverheadTally, type OverheadTurn, type TranscriptParser,
} from "./coordination-overhead.js";

export type OverheadRuntime = "claude-code" | "codex" | "pi";
export type SeatOverheadStatus = "measured" | "no_calls" | "unknown";
export type SeatOverheadUnknownReason =
  | "runtime_not_measured"     // a runtime whose transcripts this method doesn't read (terminal, omp, ...)
  | "no_transcript_recorded"   // no transcript on disk for the window yet (a seat that hasn't taken a prompt; Claude saves on the first)
  | "transcript_unreadable"    // a record Core knows of couldn't be found or read, or isn't the conversation Core recorded for it
  | "no_cost_recorded";        // measured: calls were counted, but none carried a cost, so there is no share to give

export interface SeatOverhead {
  nodeId: string;
  logicalId: string;
  sessionName: string | null;
  runtime: string | null;
  status: SeatOverheadStatus;
  reason: SeatOverheadUnknownReason | null;
  /** Codex: same rules, lower per-call accuracy. */
  rough: boolean;
  transcripts: { read: number; unreadable: number; truncated?: boolean };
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
  id: "coordination-overhead/v2.1",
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
    "Codex seats use the same rules, their shell commands included, with lower per-call accuracy; read their numbers as rough.",
    "It measures cost, not usefulness: coordination that prevents rework still counts as coordination.",
    "A prompt queued while an agent is busy doesn't start a new turn; the reply to it counts with the turn it arrived in.",
    "Unlike the method's reference implementation, no person's private notes folder is treated as scratch, so writes there count as production.",
    "Pi seats are measured by the same rules, but a tool call's kinds are read from the code it carries (senpi's eval), which is a heuristic, and a compaction's summary call is not measured.",
  ]),
});

// ---------------------------------------------------------------- incremental transcript cache

interface CachedFile { runtime: OverheadRuntime; ino: number; offset: number; rest: Buffer; parser: TranscriptParser; usedAt: number }
/** A failed read says why when the record answered but isn't the expected conversation (`mismatch`). */
export type TranscriptRead = { ok: true; turns: readonly OverheadTurn[] } | { ok: false; mismatch?: true };

const CHUNK = 1 << 20;

/** Keeps a parser per transcript file and feeds it only what was appended since the last read.
 *  Reads are asynchronous, a chunk at a time, so a long first read (a seat with weeks of history) never holds the daemon's event
 *  loop for more than one chunk's parse; one read of a file runs at a time, and the next reads only what came after it. */
export class TranscriptTurnCache {
  private files = new Map<string, CachedFile>();
  private pending = new Map<string, Promise<TranscriptRead>>();
  /** Old files' identities, read from their start (headIdentity) and never their turns. */
  private heads = new Map<string, { ino: number; size: number; mtimeMs: number; runtime: OverheadRuntime; id: string | undefined }>();
  constructor(private readonly maxFiles = 256,
    private readonly openFile: (path: string) => Promise<fs.promises.FileHandle> = (path) => fs.promises.open(path, "r")) {}

  /** The turns of one transcript as of now, or why they couldn't be read. `notBefore` (ms): a file last written before it has
   *  nothing in the window, so it answers with no turns without being parsed. `expectedId`: the native conversation Core recorded
   *  for this record; a record that names another one (by the raw reader's rule, native-record-identity.ts) is refused, never
   *  credited, and so is one with calls that names none. */
  read(path: string, runtime: OverheadRuntime, opts: { notBefore?: number; expectedId?: string } = {}): Promise<TranscriptRead> {
    const next = (this.pending.get(path) ?? Promise.resolve(null)).then(() => this.readNow(path, runtime, opts));
    this.pending.set(path, next);
    void next.then(() => { if (this.pending.get(path) === next) this.pending.delete(path); });
    return next;
  }

  private async readNow(path: string, runtime: OverheadRuntime, opts: { notBefore?: number; expectedId?: string }): Promise<TranscriptRead> {
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await this.openFile(path);
      const st = await fh.stat();
      if (!st.isFile()) return { ok: false };
      let f = this.files.get(path);
      if (!f && opts.notBefore !== undefined && st.mtimeMs < opts.notBefore) {
        // Nothing in the window, so its turns aren't parsed; but whose record it is still decides, as it does for a cached file.
        if (opts.expectedId === undefined) return { ok: true, turns: [] };
        // The identity read once is kept while the file is unchanged (same inode, size and time), so a poll doesn't read it again.
        const known = this.heads.get(path);
        const id = known && known.ino === st.ino && known.size === st.size && known.mtimeMs === st.mtimeMs && known.runtime === runtime
          ? known.id : await headIdentity(fh, runtime, st.size);
        this.heads.set(path, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, runtime, id });
        if (id === opts.expectedId) return { ok: true, turns: [] };
        if (id !== undefined) return { ok: false, mismatch: true };
        // The start of the file didn't say whose it is: read it in full, as any uncached file is.
      }
      // A different file at the path, or one that shrank, is read again from the start.
      if (!f || f.runtime !== runtime || f.ino !== st.ino || st.size < f.offset) {
        f = { runtime, ino: st.ino, offset: 0, rest: Buffer.alloc(0), parser: runtime === "pi" ? createPiTranscriptParser() : runtime === "codex" ? createCodexRolloutParser() : createClaudeTranscriptParser(), usedAt: 0 };
        this.files.set(path, f);
      }
      const buf = Buffer.alloc(CHUNK);
      while (f.offset < st.size) {
        // Each chunk is an awaited read, so other requests are served between chunks.
        const { bytesRead: n } = await fh.read(buf, 0, Math.min(CHUNK, st.size - f.offset), f.offset);
        if (n <= 0) break;
        f.offset += n;
        let data = f.rest.length ? Buffer.concat([f.rest, buf.subarray(0, n)]) : Buffer.from(buf.subarray(0, n));
        let nl: number;
        while ((nl = data.indexOf(0x0a)) >= 0) {
          const line = data.subarray(0, nl).toString("utf8");
          // Every line, an empty one included, as the raw reader reads them: an empty first line leaves a Codex rollout unidentified.
          f.parser.feed(line);
          data = data.subarray(nl + 1);
        }
        // A last line still being written waits for its newline.
        f.rest = Buffer.from(data);
      }
      // Cut short while it was read (the file ended before the size taken at the start): not read in full, so not counted as
      // read, and what was read of it is dropped: it may be refilled past where this read stopped, so the next read starts again.
      if (f.offset < st.size) { this.files.delete(path); return { ok: false }; }
      f.usedAt = Date.now();
      if (opts.expectedId !== undefined) {
        const id = f.parser.nativeId;
        // Identified from the same open file the turns came from: another conversation's record is never this seat's.
        if (id !== undefined ? id !== opts.expectedId : f.parser.turns.length > 0) return { ok: false, mismatch: true };
      }
      return { ok: true, turns: f.parser.turns };
    } catch {
      return { ok: false };
    } finally {
      if (fh) await fh.close().catch(() => { /* already closed */ });
    }
  }

  /** Drop the least recently read files beyond the cache's size, never one in `keep` (the files the read just made needs) or one
   *  being read: a rig with more transcripts than the size keeps them all, rather than reading each one cold on every poll. */
  trim(keep: ReadonlySet<string> = new Set()): void {
    for (const p of this.heads.keys()) if (!keep.has(p)) this.heads.delete(p);
    const limit = Math.max(this.maxFiles, keep.size);
    if (this.files.size <= limit) return;
    const drop = [...this.files.entries()].filter(([p]) => !keep.has(p) && !this.pending.has(p))
      .sort((x, y) => x[1].usedAt - y[1].usedAt).slice(0, this.files.size - limit);
    for (const [p] of drop) this.files.delete(p);
  }

  /** How many files it holds (tests). */
  get size(): number { return this.files.size; }
}

/** How much of an old record's start is read for its identity on each read (it isn't cached, so this repeats). */
const HEAD = 64 * 1024;

/** The conversation a record names, from its first 64 KiB only, by the raw reader's rule: undefined when that doesn't decide. */
async function headIdentity(fh: fs.promises.FileHandle, runtime: OverheadRuntime, size: number): Promise<string | undefined> {
  const buf = Buffer.alloc(Math.min(HEAD, size));
  const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
  let data = buf.subarray(0, bytesRead), nl: number;
  while ((nl = data.indexOf(0x0a)) >= 0) {
    const id = nativeIdFromLine(data.subarray(0, nl).toString("utf8"), runtime);
    if (id !== undefined) return id;
    data = data.subarray(nl + 1);
  }
  return undefined;
}

// ---------------------------------------------------------------- which files belong to a seat's window

/** Core's own timestamps ("YYYY-MM-DD HH:MM:SS", UTC) as ISO, so they compare with transcript times. */
export function coreTimeToIso(t: string): string {
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(t)) return t.replace(" ", "T") + "Z";
  return t;
}

/** unreadable: records Core couldn't look for or read (an error); absent: records the filesystem says aren't there (not saved yet). */
/** Each source carries the native id Core recorded for it (`nativeId`): the record must name that conversation to be counted. */
export interface SeatTranscripts { sources: Array<{ path: string; runtime: OverheadRuntime; nativeId?: string }>; unreadable: number; absent?: number;
  /** More sessions than one read looks through (20 pages of 50): the oldest weren't read. */
  truncated?: boolean }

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
      if (entry.runtime !== "claude-code" && entry.runtime !== "codex" && entry.runtime !== "pi") continue;
      const started = coreTimeToIso(entry.startedAt), ended = entry.endedAt ? coreTimeToIso(entry.endedAt) : null;
      if (window.until && ms(started) >= ms(window.until)) continue;
      if (ended && ms(ended) < ms(window.since)) continue;
      const rec = nativeSessionRecord(db, nodeId, entry.id, { ...opts, byStartDate: true });
      if (!rec || rec.record === null) continue; // no native id recorded for this session yet
      // Claude saves a conversation once it takes a prompt, so a recorded session with no file yet is "not saved", not a failure.
      if (rec.record === "absent") { out.absent = (out.absent ?? 0) + 1; continue; }
      if (rec.record === "unknown") { out.unreadable += 1; continue; }
      if (seen.has(rec.record)) continue;
      seen.add(rec.record);
      // The recorded native id goes with the path: the file found for it must name that conversation (finding: a filename match alone).
      // A pi record is the file itself, and the conversation it must name is read from the file's name (Pi writes the session
      // header's id into it); without that uuid in the name the file is read with no id to check against.
      const nativeId = entry.runtime === "pi" ? /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(rec.record)?.[1]
        : rec.nativeId ?? undefined;
      out.sources.push({ path: rec.record, runtime: entry.runtime, ...(nativeId ? { nativeId } : {}) });
    }
    if (!res.nextCursor) break;
    cursor = res.nextCursor;
    if (page === 19) out.truncated = true;
  }
  // The live Claude session's transcript as its status line last reported it, when the session rows don't name it yet.
  // Only from a sample its live occupant wrote (the ownership rule the context reads use), so a stale one never counts another session.
  const cur = db.prepare("SELECT transcript_path, session_id, session_name, occupant_generation FROM context_usage WHERE node_id = ?").get(nodeId) as
    { transcript_path: string | null; session_id: string | null; session_name: string | null; occupant_generation: string | null } | undefined;
  const runtime = (db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(nodeId) as { runtime: string | null } | undefined)?.runtime;
  // The sample's own conversation id goes with the path, so the opened file must be that conversation (a sample without one isn't used).
  // Another copy of a conversation the session rows found is kept as a second source for it: the read counts a conversation
  // once, from the first of its copies that reads as it (readRigOverhead).
  if (cur?.transcript_path && cur.session_id && runtime === "claude-code" && !seen.has(cur.transcript_path)
    && contextSampleOwnership(db, nodeId, { sessionId: cur.session_id, sessionName: cur.session_name, occupantGeneration: cur.occupant_generation }) === "current") {
    seen.add(cur.transcript_path);
    out.sources.push({ path: cur.transcript_path, runtime: "claude-code", nativeId: cur.session_id });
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
export async function readRigOverhead(db: Database.Database, rigRef: string, cache: TranscriptTurnCache, opts: RigOverheadOptions = {}): Promise<RigOverhead | null> {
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
  if (!until && since > observedAt) throw new OverheadInputError("since is in the future: give an until, or a since before now");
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

  // The window's end for the totals and the buckets alike: until, or the moment of this read.
  const end = until ?? observedAt;
  // Buckets are set before any file is read, so each file's buckets are tallied in the same synchronous step as its total,
  // from the same turns: a concurrent read that extends a cached file can't land between the two.
  let bounds: Array<{ from: string; until: string }> | null = null;
  if (buckets) {
    const lo = Date.parse(since), hi = Date.parse(end);
    const step = (hi - lo) / buckets; // ends stay at or before hi; on a tiny window, buckets may be empty
    bounds = Array.from({ length: buckets }, (_, i) => ({ from: new Date(lo + i * step).toISOString(),
      until: new Date(i === buckets - 1 ? hi : lo + (i + 1) * step).toISOString() }));
  }
  const seats: SeatOverhead[] = [];
  const teamBuckets = bounds ? bounds.map(() => emptyTally()) : null;
  let team = emptyTally(), seatsMeasured = 0, seatsRough = 0;
  const needed = new Set<string>();
  for (const n of nodes) {
    const base = { nodeId: n.id, logicalId: n.logical_id, sessionName: n.session_name, runtime: n.runtime, rough: n.runtime === "codex" };
    if (n.runtime !== "claude-code" && n.runtime !== "codex" && n.runtime !== "pi") {
      seats.push({ ...base, status: "unknown", reason: "runtime_not_measured", transcripts: { read: 0, unreadable: 0 }, tally: null, shares: null, series: null });
      continue;
    }
    const found = transcriptsOf(n.id, window);
    let tally = emptyTally(), read = 0, unreadable = found.unreadable;
    const seatBuckets = bounds ? bounds.map(() => emptyTally()) : null;
    // One conversation is counted once, from the first of its copies that reads as it; it's unreadable only when none does.
    const countedIds = new Set<string>(), failedIds = new Set<string>();
    for (const src of found.sources) {
      if (src.nativeId && countedIds.has(src.nativeId)) continue;
      needed.add(src.path);
      const r = await cache.read(src.path, src.runtime, { notBefore: Date.parse(since), ...(src.nativeId ? { expectedId: src.nativeId } : {}) });
      if (!r.ok) { if (src.nativeId) failedIds.add(src.nativeId); else unreadable += 1; continue; }
      if (src.nativeId) { countedIds.add(src.nativeId); failedIds.delete(src.nativeId); }
      read += 1;
      // No await between these: the total and the buckets come from the same turns.
      tally = tallyTurns(r.turns, { since, until: end }, tally);
      if (bounds && seatBuckets) bounds.forEach((b, i) => { seatBuckets[i] = tallyTurns(r.turns, { since: b.from, until: b.until }, seatBuckets[i]); });
    }
    unreadable += failedIds.size;
    const transcripts = { read, unreadable, ...(found.truncated ? { truncated: true } : {}) };
    if (read === 0) {
      seats.push({ ...base, status: "unknown", reason: unreadable > 0 ? "transcript_unreadable" : "no_transcript_recorded", transcripts, tally: null, shares: null, series: null });
      continue;
    }
    const shares = sharesOf(tally);
    // One inclusion rule for the team's totals and its buckets: a seat with counted calls is in both, even when they carry no cost
    // (a call recorded without usage); its share is then unknown, said as no cost recorded, never as "no calls".
    const included = tally.calls.P + tally.calls.C + tally.calls.O + tally.calls.H > 0;
    const series = seatBuckets ? seatBuckets.map((t, i) => { if (included) teamBuckets![i] = mergeTallies(teamBuckets![i]!, t);
      return { calls: t.calls.P + t.calls.C + t.calls.O + t.calls.H, cost: { ...t.weight.cost } }; }) : null;
    seats.push({ ...base, status: included ? "measured" : "no_calls", reason: included && !shares ? "no_cost_recorded" : null, transcripts, tally, shares, series });
    if (included) { team = mergeTallies(team, tally); seatsMeasured += 1; if (base.rough) seatsRough += 1; }
  }

  cache.trim(needed);

  const series: RigOverhead["series"] = bounds && teamBuckets
    ? bounds.map((b, i) => { const t = teamBuckets[i]!; return { ...b, calls: t.calls.P + t.calls.C + t.calls.O + t.calls.H, shares: sharesOf(t) }; })
    : null;

  return {
    rig: { id: rig.id, name: rig.name }, window, observedAt, method: OVERHEAD_METHOD,
    team: { tally: team, shares: sharesOf(team), seatsMeasured, seatsRough },
    series, seats,
    coverage: { seats: seats.length, measured: seats.filter((s) => s.status === "measured").length,
      noCalls: seats.filter((s) => s.status === "no_calls").length, unknown: seats.filter((s) => s.status === "unknown").length },
  };
}
