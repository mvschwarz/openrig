import type Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeForkStorage, forkReopenResult, type ClaudeForkStorage, type ForkReopenResult } from "./claude-fork-reopen.js";
import { claudeConfigRootFor, effectiveRuntimeHome, RUNTIME_HOME_VAR } from "./seat-runtime-home.js";
import { toExchange } from "./session-jsonl.js";
import { FRESH_RECAP_HEADER } from "./predecessor-recap-resolver.js";

/** What started a session, as the start path that wrote its row recorded it once the launch's result was known (migration 210). */
export type SessionContinuity = "resumed" | "fresh" | "rebuilt" | "forked" | "failed" | "adopted";
/** What Core saw of a predecessor recap sent as this session's first input, as saved on its row by the path that sent it:
 *  - "consumed": a fresh launch's recap was seen leaving Claude's input box (startup); a handover's packet send was seen
 *    consumed; or a runtime switch committed, which happens only after the successor confirmed its packet;
 *  - "accepted": typed and submitted on a runtime whose input box isn't read (Codex), or a handover packet reported so;
 *  - "unconfirmed": sent, but nothing showed whether it was submitted;
 *  - "none": no recap was sent.
 *  None of these says the agent read it. */
export type SessionRecap = "consumed" | "accepted" | "unconfirmed" | "none";
/** A recap as the native-sessions list reports it: the saved value; "seen_in_record" when a recap saved as "accepted" or
 *  "unconfirmed" now shows as a user message at the start of the session's own record (observed by the read, never
 *  saved); "unknown" when the row recorded none (a row from before migration 210). */
export type ListedRecap = SessionRecap | "seen_in_record" | "unknown";

/** One start into a native session: a launch (its own Core session row), or an in-place restart that kept the row. */
export type NativeSessionLaunch =
  | { kind: "launch"; sessionId: string; startedAt: string; continuity: SessionContinuity | null; recap: ListedRecap }
  | { kind: "restart_in_place"; at: string; outcome: string };

/** One native session of a seat: the launches that kept the same native conversation, folded. Never a native id or token. */
export interface NativeSessionEntry {
  /** The earliest Core session row of this native session: a stable id Core recorded, which a reader names it by. */
  id: string;
  startedAt: string;
  /** When its last row was superseded or exited, as recorded. Null while it's live, and when the end wasn't recorded
   *  (rows from before migration 210): the next session's start doesn't prove when this one ended. */
  endedAt: string | null;
  /** The seat's live native session. */
  current: boolean;
  runtime: string | null;
  /** How this native session BEGAN: its first launch's facts. Null: not recorded (a row from before migration 210). */
  continuity: SessionContinuity | null;
  recap: ListedRecap;
  /** Every start into this native session, in order: its first launch, any later launch that resumed it, and in-place
   *  restarts from their recorded events. */
  launches: NativeSessionLaunch[];
  /** Whether its native record is still where the seat's runtime home keeps it. Null when that can't be told: no native
   *  id recorded, a runtime whose records aren't read here, a home that couldn't be read, or a Codex record that isn't in
   *  the folders for its start date (the list doesn't search a whole Codex home). */
  readable: boolean | null;
  /** Only on Claude forks. The storage observation and the exact session's reopen evidence are independent. */
  claudeFork?: { storage: ClaudeForkStorage; reopen: ForkReopenResult };
}

export interface NativeSessionsPage {
  sessions: NativeSessionEntry[];
  /** Pass as `cursor` for the next, older page. Null when this page reaches the seat's first session. */
  nextCursor: string | null;
}

interface Row {
  id: string; status: string; resume_type: string | null; resume_token: string | null; resume_rotated_from: string | null;
  resume_rotated_process: string | null; created_at: string; ended_at: string | null;
  continuity: SessionContinuity | null; recap: SessionRecap | null; agent_app: string | null;
  fork_reopen_native_id: string | null; fork_reopen_attempt_id: string | null;
  fork_reopen_generation: string | null; fork_reopen_result: ForkReopenResult | null;
}

const ENDED = new Set(["superseded", "exited"]);
const DEFAULT_HOME = { "claude-code": ".claude", codex: ".codex" } as const;
export const NATIVE_SESSIONS_PAGE = { default: 10, max: 50 } as const;
const ROW_COLUMNS = "id, status, resume_type, resume_token, resume_rotated_from, resume_rotated_process, created_at, ended_at, continuity, recap, agent_app, "
  + "fork_reopen_native_id, fork_reopen_attempt_id, fork_reopen_generation, fork_reopen_result";

/** The conversation a row continued: its recorded rotation, unless that rotation re-anchors a later move inside the launched
 *  process (`/clear`, an in-process `/resume`) to the launch's token (`by` on its process record, session-registry.ts). Such a
 *  row holds a new conversation, not the launch's continued, so it keeps its own entry. */
function continuedFrom(row: Pick<Row, "resume_rotated_from" | "resume_rotated_process">): string | null {
  const from = row.resume_rotated_from?.trim() ? row.resume_rotated_from : null;
  if (from === null) return null;
  try {
    const process = JSON.parse(row.resume_rotated_process ?? "null") as { by?: unknown } | null;
    if (process && typeof process === "object" && typeof process.by === "string") return null;
  } catch { /* an unreadable record reads as recorded */ }
  return from;
}

/** The runtime a row's native id belongs to, from the kind of id Core recorded. */
export function runtimeOfRow(resumeType: string | null, agentApp: string | null): string | null {
  if (resumeType === "claude_id") return "claude-code";
  if (resumeType === "codex_id") return "codex";
  if (resumeType === "pi_session_file") return "pi";
  if (resumeType?.startsWith("omp_")) return "omp";
  if (resumeType?.startsWith("community:")) return resumeType.slice("community:".length) || agentApp;
  return agentApp;
}

/** A page of a seat's native sessions, by its node identity (never by name): one entry per native conversation, the one
 *  started into most recently first. `cursor` is the id of the last entry of the previous page. Null when the cursor isn't
 *  one of this node's entries. */
export function nativeSessionsForNode(db: Database.Database, nodeId: string,
  opts: { limit?: number; cursor?: string; env?: NodeJS.ProcessEnv; homedir?: string } = {}): NativeSessionsPage | null {
  const rows = db.prepare(`SELECT ${ROW_COLUMNS} FROM sessions WHERE node_id = ? ORDER BY created_at, rowid`).all(nodeId) as Row[];
  const groups = foldNativeSessions(rows);
  const restarts = restartsInPlace(db, nodeId, rows, groups);
  // Rows are in start order, so a group's last row is its latest start; the newest row overall is the seat's current one.
  const order = new Map(rows.map((r, i) => [r.id, i]));
  const latestStart = (g: { rows: Row[] }) => order.get(g.rows[g.rows.length - 1]!.id)!;
  const newest = groups.map((g, i) => ({ g, i })).sort((a, b) => latestStart(b.g) - latestStart(a.g));
  const newestRow = rows[rows.length - 1];
  let from = 0;
  if (opts.cursor !== undefined) {
    const at = newest.findIndex(({ g }) => g.rows[0]!.id === opts.cursor);
    if (at < 0) return null;
    from = at + 1;
  }
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? NATIVE_SESSIONS_PAGE.default)), NATIVE_SESSIONS_PAGE.max);
  const page = newest.slice(from, from + limit);
  const env = opts.env ?? process.env, home = opts.homedir ?? os.homedir();
  // A read stays a read: nothing here writes, and each native record is looked up once per request, in the folders its
  // start date puts it in (Codex), never by walking the whole home.
  const records = new Map<string, string | "absent" | "unknown">();
  const recordOf = (runtime: "claude-code" | "codex", nativeId: string, startedAt: string) => {
    const key = `${runtime}\0${nativeId}`;
    if (!records.has(key)) records.set(key, findNativeRecord(seatRecordHome(db, nodeId, runtime, env, home), runtime, nativeId, { startedAt }));
    return records.get(key)!;
  };
  const node = db.prepare("SELECT cwd FROM nodes WHERE id = ?").get(nodeId) as { cwd: string | null } | undefined;
  const sessions = page.map(({ g, i }): NativeSessionEntry => {
    const first = g.rows[0]!, last = g.rows[g.rows.length - 1]!;
    const live = !ENDED.has(last.status);
    const runtime = runtimeOfRow(last.resume_type, last.agent_app);
    const recaps = new Map(g.rows.map((r) => [r.id, listedRecap(r, first.created_at, recordOf)]));
    const launches = [
      ...g.rows.map((r): NativeSessionLaunch => ({ kind: "launch", sessionId: r.id, startedAt: r.created_at,
        continuity: r.continuity ?? null, recap: recaps.get(r.id)! })),
      ...(restarts.get(i) ?? []),
    ].sort((a, b) => launchAt(a).localeCompare(launchAt(b)));
    const record = !last.resume_token?.trim() ? null
      : runtime === "pi" ? piNativeRecord(last.resume_token)
      : runtime === "claude-code" || runtime === "codex" ? recordOf(runtime, last.resume_token, first.created_at)
      : null;
    return {
      id: first.id, startedAt: first.created_at, endedAt: live ? null : last.ended_at ?? null, current: live && last.id === newestRow?.id,
      runtime, continuity: first.continuity ?? null, recap: recaps.get(first.id)!, launches,
      readable: record === null || record === "unknown" ? null : record !== "absent",
      ...(first.continuity === "forked" && first.resume_type === "claude_id" ? { claudeFork: {
        storage: claudeForkStorage(path.resolve(node?.cwd ?? process.cwd(), claudeConfigRootFor(db, nodeId, env, home), "projects"),
          first.resume_token),
        reopen: forkReopenResult(first),
      } } : {}),
    };
  });
  return { sessions, nextCursor: from + limit < newest.length && page.length ? page[page.length - 1]!.g.rows[0]!.id : null };
}

/** Rows in start order, folded into one group per native conversation: rows of the same runtime whose recorded native id
 *  is the same (a resume, even one that came back after another session), or that recorded a rotation from it. A row with
 *  no native id is never merged. Each group keeps its rows in start order. */
function foldNativeSessions(rows: Row[]): Array<{ rows: Row[]; keys: Set<string>; runtime: string | null }> {
  const groups: Array<{ rows: Row[]; keys: Set<string>; runtime: string | null }> = [];
  const order = new Map(rows.map((r, i) => [r.id, i]));
  for (const row of rows) {
    const runtime = runtimeOfRow(row.resume_type, row.agent_app);
    const nativeId = row.resume_token?.trim() ? row.resume_token : null;
    const rotatedFrom = continuedFrom(row);
    const matching = nativeId === null ? [] : groups.filter(g => g.runtime === runtime
      && (g.keys.has(nativeId) || (rotatedFrom !== null && g.keys.has(rotatedFrom))));
    const group = matching[0];
    if (group) {
      // A later rotation can connect conversations whose rows were first recorded separately. Keep their earliest
      // entry id, all launches in order, and every proven identity in one group.
      for (const other of matching.slice(1)) {
        group.rows.push(...other.rows);
        for (const key of other.keys) group.keys.add(key);
        groups.splice(groups.indexOf(other), 1);
      }
      group.rows.push(row);
      group.rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      group.keys.add(nativeId!);
      if (rotatedFrom !== null) group.keys.add(rotatedFrom);
    } else groups.push({ rows: [row], keys: new Set(nativeId === null ? [] : [nativeId, ...(rotatedFrom ? [rotatedFrom] : [])]), runtime });
  }
  return groups;
}

const launchAt = (l: NativeSessionLaunch): string => l.kind === "launch" ? l.startedAt : l.at;

/** A row's recap as the list reports it. One saved as "unconfirmed" or "accepted" reads "seen_in_record" when it shows in
 *  the session's own record as a user message, as `rig walk` confirms a piece: evidence the agent received it, never a
 *  resend. Observed by this read and not saved, so a GET never writes. Only the start of the record is read: the recap is
 *  one of a fresh session's first inputs. */
function listedRecap(row: Row, startedAt: string,
  recordOf: (runtime: "claude-code" | "codex", nativeId: string, startedAt: string) => string | "absent" | "unknown"): ListedRecap {
  if (row.recap !== "unconfirmed" && row.recap !== "accepted") return row.recap ?? "unknown";
  const runtime = runtimeOfRow(row.resume_type, row.agent_app);
  if (!row.resume_token?.trim() || (runtime !== "claude-code" && runtime !== "codex")) return row.recap;
  const record = recordOf(runtime, row.resume_token, startedAt);
  return record !== "absent" && record !== "unknown" && userMessageInRecordStart(record, FRESH_RECAP_HEADER) ? "seen_in_record" : row.recap;
}

const RECORD_START_BYTES = 1024 * 1024;

/** Whether a user-role message in the first part of a native record contains the text (Claude's `message.role` or a
 *  Codex rollout's `payload.role`). An assistant line quoting it doesn't count. */
function userMessageInRecordStart(file: string, text: string): boolean {
  let head: string;
  try {
    const fd = fs.openSync(file, "r");
    try { const buf = Buffer.alloc(RECORD_START_BYTES); head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString("utf8"); }
    finally { fs.closeSync(fd); }
  } catch { return false; }
  return head.split("\n").some((line) => {
    if (!line.includes(text)) return false;
    try {
      const exchange = toExchange(JSON.parse(line));
      return exchange?.role === "user" && exchange.content.includes(text);
    } catch { return false; }
  });
}

/** In-place restarts (which keep their session row) from their recorded finish events, by the group whose row was the
 *  newest started before the event. A restart whose event isn't kept doesn't appear. */
function restartsInPlace(db: Database.Database, nodeId: string, rows: Row[], groups: Array<{ rows: Row[] }>):
  Map<number, NativeSessionLaunch[]> {
  const byRow = new Map<string, number>();
  groups.forEach((g, i) => g.rows.forEach((r) => byRow.set(r.id, i)));
  const found = new Map<number, NativeSessionLaunch[]>();
  let events: Array<{ payload: string; created_at: string }> = [];
  try {
    events = db.prepare("SELECT payload, created_at FROM events WHERE node_id = ? AND type = 'seat.restart_in_place_finished' ORDER BY seq")
      .all(nodeId) as typeof events;
  } catch { return found; }
  for (const event of events) {
    let payload: { outcome?: unknown; sessionId?: unknown; runtime?: unknown; conversationId?: unknown } = {};
    try { const value = JSON.parse(event.payload); if (value && typeof value === "object") payload = value; } catch { /* legacy event: use only an unambiguous time match */ }
    let i: number | undefined;
    if (typeof payload.sessionId === "string") {
      i = byRow.get(payload.sessionId);
    } else if (payload.runtime === "claude-code" && typeof payload.conversationId === "string" && payload.conversationId.trim()) {
      const at = groups.findIndex(g => g.rows.some(r => runtimeOfRow(r.resume_type, r.agent_app) === "claude-code"
        && (r.resume_token === payload.conversationId || continuedFrom(r) === payload.conversationId)));
      if (at >= 0) i = at;
    } else {
      const before = rows.filter(r => r.created_at <= event.created_at);
      const latest = before.at(-1);
      // SQLite timestamps have second resolution. Two conversations starting in that second cannot be distinguished
      // by time alone; an older event without its session identity must not be assigned to either by guesswork.
      const possible = new Set(before.filter(r => r.created_at === latest?.created_at).map(r => byRow.get(r.id)!));
      if (possible.size === 1) i = possible.values().next().value;
    }
    if (i === undefined) continue;
    const outcome = typeof payload.outcome === "string" ? payload.outcome : "unknown";
    found.set(i, [...(found.get(i) ?? []), { kind: "restart_in_place", at: event.created_at, outcome }]);
  }
  return found;
}

/** A native record of this seat's, by the native id Core recorded for one of its sessions: found in the seat's runtime home. */
export function seatNativeRecord(db: Database.Database, nodeId: string, runtime: "claude-code" | "codex", nativeId: string,
  opts: { env?: NodeJS.ProcessEnv; homedir?: string; startedAt?: string } = {}): string | "absent" | "unknown" {
  return findNativeRecord(seatRecordHome(db, nodeId, runtime, opts.env ?? process.env, opts.homedir ?? os.homedir()), runtime, nativeId,
    opts.startedAt ? { startedAt: opts.startedAt } : {});
}

/** A pi record is the transcript file itself: Core records its absolute path as the session's token (resume-token-validation.ts)
 *  and Pi appends to it in place, so there is no home to search. "absent" only when the filesystem says so; "unknown" when the
 *  path couldn't be read. */
export function piNativeRecord(file: string): string | "absent" | "unknown" {
  try { const st = fs.statSync(file); return st.isFile() ? file : "unknown"; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown"; }
}

/** Whether Claude has never saved the conversation `nativeId` names in a seat's records: its projects folder is there and
 *  readable, and holds no file for that id. A missing projects folder (records kept somewhere OpenRig doesn't know) or an
 *  unreadable one is never read as "never saved". Claude saves a conversation once it takes a prompt. */
export function claudeConversationNeverSaved(db: Database.Database, nodeId: string, nativeId: string,
  opts: { env?: NodeJS.ProcessEnv; homedir?: string } = {}): boolean {
  const home = seatRecordHome(db, nodeId, "claude-code", opts.env ?? process.env, opts.homedir ?? os.homedir());
  try { if (!fs.statSync(path.join(home, "projects")).isDirectory()) return false; } catch { return false; }
  return findNativeRecord(home, "claude-code", nativeId) === "absent";
}

/** The home a seat's records live in: the seat's own, else the daemon's, else the runtime's native default. */
function seatRecordHome(db: Database.Database, nodeId: string, runtime: "claude-code" | "codex", env: NodeJS.ProcessEnv, homedir: string): string {
  return effectiveRuntimeHome(db, nodeId, runtime, env[RUNTIME_HOME_VAR[runtime]] || undefined) ?? path.join(homedir, DEFAULT_HOME[runtime]);
}

/** A native record's file in a home, by its native id: Claude keeps `projects/<project>/<id>.jsonl`, Codex keeps
 *  `sessions/YYYY/MM/DD/rollout-…-<id>.jsonl`. "absent" only when the filesystem says so; "unknown" when a path couldn't be
 *  read (for Codex's walk, any folder below `sessions`, one removed during the walk included) or the walk ran out of budget. Where Claude has the id under two projects, the newest file is the record.
 *  With `startedAt` (when Core first recorded the session, UTC), Codex is looked for only in that date's folder and the
 *  days either side (Codex names its folders by local date), and a miss there is "unknown", never "absent". */
export function findNativeRecord(home: string, runtime: "claude-code" | "codex", nativeId: string,
  opts: { startedAt?: string } = {}): string | "absent" | "unknown" {
  try {
    if (runtime === "claude-code") {
      const projects = path.join(home, "projects");
      let best: { file: string; mtime: number } | null = null, unreadable = false;
      for (const dir of fs.readdirSync(projects)) {
        const file = path.join(projects, dir, `${nativeId}.jsonl`);
        try { const st = fs.statSync(file); if (st.isFile() && (!best || st.mtimeMs > best.mtime)) best = { file, mtime: st.mtimeMs }; }
        catch (e) { const code = (e as NodeJS.ErrnoException).code; if (code !== "ENOENT" && code !== "ENOTDIR") unreadable = true; }
      }
      return best ? best.file : unreadable ? "unknown" : "absent";
    }
    const suffix = `-${nativeId}.jsonl`;
    const day = opts.startedAt ? Date.parse(`${opts.startedAt.slice(0, 10)}T00:00:00Z`) : NaN;
    if (!Number.isNaN(day)) {
      const sessions = path.join(home, "sessions");
      fs.statSync(sessions); // no sessions folder at all: absent (ENOENT, below)
      for (const offset of [0, -1, 1]) {
        const date = new Date(day + offset * 86_400_000).toISOString().slice(0, 10).split("-");
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(path.join(sessions, ...date), { withFileTypes: true }); } catch { continue; }
        // Only a file is a record, as the walk below reads them: a folder with a rollout's name doesn't hide the real one.
        const entry = entries.find((e) => e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(suffix));
        if (entry) return path.join(sessions, ...date, entry.name);
      }
      return "unknown";
    }
    let budget = 50_000, interrupted = false;
    const walk = (dir: string, depth: number): string | null | undefined => {
      let entries: fs.Dirent[];
      // Only a missing sessions folder itself is absent (the outer catch). A folder inside it that can't be read, one
      // that went away during the walk included, leaves what it held unseen.
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { if (depth === 0) throw e; interrupted = true; return null; }
      for (const entry of entries) {
        if (--budget < 0) return undefined;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory() && depth < 3) { const inner = walk(full, depth + 1); if (inner !== null) return inner; }
        else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(suffix)) return full;
      }
      return null;
    };
    const found = walk(path.join(home, "sessions"), 0);
    return found === undefined || (found === null && interrupted) ? "unknown" : found ?? "absent";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown";
  }
}

/** An earlier session of this node, by the id its native-sessions entry carries (its earliest row): the native id and
 *  runtime Core recorded for it, and where its record is. Null when that row isn't this node's, or isn't the first row of a
 *  native session (an entry id is never a later row's). */
export function nativeSessionRecord(db: Database.Database, nodeId: string, entryId: string,
  opts: { env?: NodeJS.ProcessEnv; homedir?: string; byStartDate?: boolean } = {}):
  { nativeId: string | null; runtime: string | null; record: string | "absent" | "unknown" | null } | null {
  const rows = db.prepare(`SELECT ${ROW_COLUMNS} FROM sessions WHERE node_id = ? ORDER BY created_at, rowid`).all(nodeId) as Row[];
  const group = foldNativeSessions(rows).find((g) => g.rows[0]!.id === entryId);
  if (!group) return null;
  const last = group.rows[group.rows.length - 1]!;
  const runtime = runtimeOfRow(last.resume_type, last.agent_app);
  if (!last.resume_token?.trim()) return { nativeId: null, runtime, record: null };
  if (runtime === "pi") return { nativeId: last.resume_token, runtime, record: piNativeRecord(last.resume_token) };
  if (runtime !== "claude-code" && runtime !== "codex") return { nativeId: last.resume_token, runtime, record: null };
  // byStartDate: a Codex record is looked up in the folders its start date puts it in, as the native-sessions list does, never by
  // walking the whole home (a polling reader asks this every few seconds).
  return { nativeId: last.resume_token, runtime, record: seatNativeRecord(db, nodeId, runtime, last.resume_token,
    { env: opts.env, homedir: opts.homedir, ...(opts.byStartDate ? { startedAt: group.rows[0]!.created_at } : {}) }) };
}
