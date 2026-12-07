import type Database from "better-sqlite3";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { findClaudeTranscriptByToken } from "./continuity-policy-materializer.js";
import { validateResumeToken } from "./resume-token-validation.js";

export type ClaudeForkStorage = "interactive_only" | "stored" | "unknown";

export function claudeForkStorage(projects: string, token: string | null | undefined): ClaudeForkStorage {
  if (!token || !validateResumeToken("claude-code", token).ok) return "unknown";
  try {
    const file = findClaudeTranscriptByToken(path.resolve(projects), token, "require-complete");
    if (!file) return "interactive_only";
    accessSync(file, constants.R_OK);
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0 ? "stored" : "unknown";
  } catch { return "unknown"; }
}

export type ForkReopenResult = "ready" | "unavailable" | "unknown";

export interface ClaudeForkSession {
  id: string;
  node_id: string;
  resume_token: string;
  fork_reopen_native_id: string | null;
  fork_reopen_result: ForkReopenResult | null;
  fork_reopen_attempt_id: string | null;
  fork_reopen_generation: string | null;
}

export function claudeForkForResume(db: Database.Database, nodeId: string,
  resumeType: string | null | undefined, nativeId: string | null | undefined): ClaudeForkSession | undefined {
  if (resumeType != null && resumeType !== "claude_id" || !nativeId) return undefined;
  return db.prepare(`SELECT id, node_id, resume_token, fork_reopen_native_id, fork_reopen_result,
      fork_reopen_attempt_id, fork_reopen_generation FROM sessions
    WHERE node_id = ? AND resume_type = 'claude_id' AND resume_token = ? AND continuity = 'forked'
    ORDER BY rowid DESC LIMIT 1`).get(nodeId, nativeId) as ClaudeForkSession | undefined;
}

export function forkReopenResult(row: Omit<ClaudeForkSession, "id" | "node_id" | "resume_token"> & { resume_token: string | null }): ForkReopenResult {
  return row.resume_token && row.fork_reopen_native_id === row.resume_token && row.fork_reopen_attempt_id && row.fork_reopen_generation
    ? row.fork_reopen_result ?? "unknown" : "unknown";
}

/** The native attempt may have awaited across a change of occupant. Keep evidence only for the launch that
 * still owns the seat, and only while the fork's saved native identity matches the one it attempted. */
export function recordForkReopen(db: Database.Database, fork: ClaudeForkSession, attemptId: string,
  generation: string | undefined, result: ForkReopenResult): void {
  if (!generation || attemptId === fork.id) return;
  db.prepare(`UPDATE sessions SET fork_reopen_result = :result, fork_reopen_native_id = :nativeId,
      fork_reopen_attempt_id = :attemptId, fork_reopen_generation = :generation
    WHERE id = :forkId AND resume_type = 'claude_id' AND resume_token = :nativeId
      AND continuity = 'forked'
      AND :attemptId = (SELECT latest.id FROM sessions latest WHERE latest.node_id = sessions.node_id
        AND latest.rowid > sessions.rowid ORDER BY latest.rowid DESC LIMIT 1)
      AND :generation = (SELECT generation_uuid FROM occupant_tenures WHERE node_id = sessions.node_id
        ORDER BY generation_ordinal DESC LIMIT 1)
      AND (fork_reopen_native_id IS NOT :nativeId OR (
        fork_reopen_result IS NOT 'unavailable'
        AND (:result <> 'unknown' OR fork_reopen_result IS NOT 'ready')))`)
    .run({ result, nativeId: fork.resume_token, attemptId, generation, forkId: fork.id });
}

export function forkUnavailableMessage(db: Database.Database, fork: ClaudeForkSession): string {
  const earlier = db.prepare(`SELECT s.id FROM sessions s JOIN sessions fork ON fork.id = ?
    WHERE s.node_id = fork.node_id AND s.rowid < fork.rowid AND s.resume_type = 'claude_id'
      AND s.resume_token IS NOT NULL AND s.resume_token <> fork.resume_token
    ORDER BY s.rowid DESC LIMIT 1`).get(fork.id) as { id: string } | undefined;
  const choice = earlier
    ? `An earlier Claude conversation (recorded session ${earlier.id}) is an explicit recovery choice.`
    : "Choose an earlier saved conversation in Claude if one is available.";
  return `Claude reported that it could not reopen this fork. ${choice} OpenRig awaits your choice before starting another conversation.`;
}
