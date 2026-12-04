import type Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { effectiveRuntimeHome, RUNTIME_HOME_VAR } from "./seat-runtime-home.js";

/** What started a session, as the start path that wrote its row recorded it (migration 210). */
export type SessionContinuity = "resumed" | "fresh" | "rebuilt" | "forked" | "failed" | "adopted";
export type SessionRecap = "delivered" | "none";

/** One native session of a seat: the launches that kept the same native conversation, folded. Never a native id or token. */
export interface NativeSessionEntry {
  /** The earliest Core session row of this native session: a stable id Core recorded, which a reader names it by. */
  id: string;
  startedAt: string;
  /** When its last row was superseded or exited. Rows written before that was recorded take the next session's start,
   *  marked derived. Null while it's live, or when nothing says. */
  endedAt: string | null;
  endedAtDerived?: true;
  /** The seat's live native session. */
  current: boolean;
  runtime: string | null;
  /** Null: not recorded (a row written before this was kept). Never inferred from the node's latest outcome. */
  continuity: SessionContinuity | null;
  recap: SessionRecap | "unknown";
  /** Whether its native record is still where the seat's runtime home keeps it. Null when that can't be told: no native
   *  id recorded, a runtime whose records aren't read here, or a home that couldn't be read. */
  readable: boolean | null;
}

interface Row {
  id: string; status: string; resume_type: string | null; resume_token: string | null; resume_rotated_from: string | null;
  created_at: string; ended_at: string | null; continuity: SessionContinuity | null; recap: SessionRecap | null; agent_app: string | null;
}

const ENDED = new Set(["superseded", "exited"]);
const DEFAULT_HOME = { "claude-code": ".claude", codex: ".codex" } as const;

/** The runtime a row's native id belongs to, from the kind of id Core recorded. */
export function runtimeOfRow(resumeType: string | null, agentApp: string | null): string | null {
  if (resumeType === "claude_id") return "claude-code";
  if (resumeType === "codex_id") return "codex";
  if (resumeType === "pi_session_file") return "pi";
  if (resumeType?.startsWith("omp_")) return "omp";
  if (resumeType?.startsWith("community:")) return resumeType.slice("community:".length) || agentApp;
  return agentApp;
}

/** A seat's native sessions, newest first, by its node identity (never by name). Consecutive rows that kept the same native
 *  id (a resume, or a Claude rotation that recorded where it came from) are one session; the same id coming back later after
 *  another session started is a new entry, so the order stays the order things happened in. */
export function nativeSessionsForNode(db: Database.Database, nodeId: string, opts: { limit?: number; env?: NodeJS.ProcessEnv; homedir?: string } = {}): NativeSessionEntry[] {
  const rows = db.prepare(
    `SELECT id, status, resume_type, resume_token, resume_rotated_from, created_at, ended_at, continuity, recap, agent_app
       FROM sessions WHERE node_id = ? ORDER BY created_at, rowid`,
  ).all(nodeId) as Row[];
  const groups = foldNativeSessions(rows);
  const env = opts.env ?? process.env, home = opts.homedir ?? os.homedir();
  const entries = groups.map((g, i): NativeSessionEntry => {
    const first = g.rows[0]!, last = g.rows[g.rows.length - 1]!;
    const live = !ENDED.has(last.status);
    const next = groups[i + 1]?.rows[0];
    const ended: Pick<NativeSessionEntry, "endedAt" | "endedAtDerived"> = live ? { endedAt: null }
      : last.ended_at ? { endedAt: last.ended_at }
      : next ? { endedAt: next.created_at, endedAtDerived: true } : { endedAt: null };
    const runtime = runtimeOfRow(last.resume_type, last.agent_app);
    return {
      id: first.id, startedAt: first.created_at, ...ended, current: live && i === groups.length - 1, runtime,
      continuity: first.continuity ?? null, recap: first.recap ?? "unknown",
      readable: readableRecord(db, nodeId, runtime, last.resume_token, env, home),
    };
  });
  return entries.reverse().slice(0, opts.limit ?? 10);
}

/** Rows in start order, folded: consecutive rows that kept one native id (a resume, or a Claude rotation that recorded
 *  where it came from) are one native session; the same id coming back after another session started is a new one. */
function foldNativeSessions(rows: Row[]): Array<{ rows: Row[]; keys: Set<string> }> {
  const groups: Array<{ rows: Row[]; keys: Set<string> }> = [];
  for (const row of rows) {
    const prev = groups[groups.length - 1];
    const joins = prev && row.resume_token !== null
      && (prev.keys.has(row.resume_token) || (row.resume_rotated_from !== null && prev.keys.has(row.resume_rotated_from)));
    if (joins) { prev.rows.push(row); prev.keys.add(row.resume_token!); }
    else groups.push({ rows: [row], keys: new Set(row.resume_token !== null ? [row.resume_token] : []) });
  }
  return groups;
}

/** Whether a native record is in the seat's runtime home. Only Claude Code and Codex records are read here. */
function readableRecord(db: Database.Database, nodeId: string, runtime: string | null, nativeId: string | null,
  env: NodeJS.ProcessEnv, homedir: string): boolean | null {
  if (!nativeId || (runtime !== "claude-code" && runtime !== "codex")) return null;
  const found = findNativeRecord(seatRecordHome(db, nodeId, runtime, env, homedir), runtime, nativeId);
  return found === "absent" ? false : found === "unknown" ? null : true;
}

/** The home a seat's records live in: the seat's own, else the daemon's, else the runtime's native default. */
function seatRecordHome(db: Database.Database, nodeId: string, runtime: "claude-code" | "codex", env: NodeJS.ProcessEnv, homedir: string): string {
  return effectiveRuntimeHome(db, nodeId, runtime, env[RUNTIME_HOME_VAR[runtime]] || undefined) ?? path.join(homedir, DEFAULT_HOME[runtime]);
}

/** A native record's file in a home, by its native id: Claude keeps `projects/<project>/<id>.jsonl`, Codex keeps
 *  `sessions/YYYY/MM/DD/rollout-…-<id>.jsonl`. "absent" only when the filesystem says so; "unknown" when a path couldn't be
 *  read or Codex's walk ran out of budget. Where Claude has the id under two projects, the newest file is the record. */
export function findNativeRecord(home: string, runtime: "claude-code" | "codex", nativeId: string): string | "absent" | "unknown" {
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
    let budget = 50_000;
    const suffix = `-${nativeId}.jsonl`;
    const walk = (dir: string, depth: number): string | null | undefined => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (--budget < 0) return undefined;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory() && depth < 3) { const inner = walk(full, depth + 1); if (inner !== null) return inner; }
        else if (entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(suffix)) return full;
      }
      return null;
    };
    const found = walk(path.join(home, "sessions"), 0);
    return found === undefined ? "unknown" : found ?? "absent";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown";
  }
}

/** An earlier session of this node, by the id its native-sessions entry carries (its earliest row): the native id and
 *  runtime Core recorded for it, and where its record is. Null when that row isn't this node's, or isn't the first row of a
 *  native session (an entry id is never a later row's). */
export function nativeSessionRecord(db: Database.Database, nodeId: string, entryId: string, opts: { env?: NodeJS.ProcessEnv; homedir?: string } = {}):
  { nativeId: string | null; runtime: string | null; record: string | "absent" | "unknown" | null } | null {
  const rows = db.prepare(
    `SELECT id, status, resume_type, resume_token, resume_rotated_from, created_at, ended_at, continuity, recap, agent_app
       FROM sessions WHERE node_id = ? ORDER BY created_at, rowid`,
  ).all(nodeId) as Row[];
  const group = foldNativeSessions(rows).find((g) => g.rows[0]!.id === entryId);
  if (!group) return null;
  const last = group.rows[group.rows.length - 1]!;
  const runtime = runtimeOfRow(last.resume_type, last.agent_app);
  if (!last.resume_token || (runtime !== "claude-code" && runtime !== "codex")) return { nativeId: last.resume_token, runtime, record: null };
  return { nativeId: last.resume_token, runtime,
    record: findNativeRecord(seatRecordHome(db, nodeId, runtime, opts.env ?? process.env, opts.homedir ?? os.homedir()), runtime, last.resume_token) };
}
