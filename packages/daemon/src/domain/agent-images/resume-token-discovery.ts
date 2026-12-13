import { contextSampleOwnership } from "../context-sample-ownership.js";
import { savedSessionName } from "../session-registry.js";
// Fork Primitive + Starter Agent Images v0 (PL-016) — runtime-specific
// resume-token discovery.
//
// Given a canonical session name, returns the native conversation id
// the runtime uses for fork/resume. Shared between SnapshotCapturer
// (capture into image) and the /api/agent-images/fork route (one-shot
// fork without snapshot side effect).
//
// Honest failure mode: returns null when no token is available rather
// than fabricating one (docs/as-built/architecture/adapters-and-runtimes.md § Resume honesty).

import type Database from "better-sqlite3";

export type DiscoveryRuntime = "claude-code" | "codex";

export interface DiscoveryResult {
  runtime: DiscoveryRuntime;
  /** Native conversation id (Claude resume_token / Codex thread_id /
   *  external_session_name for external-CLI Codex seats). null when
   *  the daemon can't surface one yet. */
  nativeId: string | null;
  /** PL-016 source-cwd behavior: source
   *  seat's resolved cwd from the nodes table. Captured here so
   *  SnapshotCapturer (and any future fork route) can persist it on
   *  the manifest without an additional query. null when the source
   *  node has no recorded cwd. */
  nodeCwd: string | null;
}

export interface DiscoveryFailure {
  code: "session_not_found" | "runtime_unsupported";
  message: string;
}

export type DiscoveryOutcome = { ok: true; result: DiscoveryResult } | { ok: false; failure: DiscoveryFailure };

export function discoverResumeToken(db: Database.Database, sourceSession: string, nodeId?: string): DiscoveryOutcome {
  sourceSession = savedSessionName(db, sourceSession);
  // A caller that has selected a node must not borrow a newer archived same-name node's conversation.
  const sessionRow = (nodeId === undefined
    ? db.prepare("SELECT id, node_id, resume_token FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1").get(sourceSession)
    : db.prepare("SELECT id, node_id, resume_token FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY id DESC LIMIT 1").get(nodeId, sourceSession)
  ) as { id: string; node_id: string; resume_token: string | null } | undefined;
  if (!sessionRow) {
    return {
      ok: false,
      failure: {
        code: "session_not_found",
        message: `Source session '${sourceSession}' not found. Run 'rig ps --nodes' to see what's running.`,
      },
    };
  }
  const nodeRow = db
    .prepare("SELECT runtime, cwd FROM nodes WHERE id = ?")
    .get(sessionRow.node_id) as { runtime: string | null; cwd: string | null } | undefined;
  const runtime = nodeRow?.runtime ?? null;
  const nodeCwd = nodeRow?.cwd ?? null;
  if (runtime !== "claude-code" && runtime !== "codex") {
    return {
      ok: false,
      failure: {
        code: "runtime_unsupported",
        message: `Source session '${sourceSession}' has runtime '${runtime ?? "(unknown)"}' which has no native fork primitive. Only claude-code and codex sessions can be forked.`,
      },
    };
  }
  if (runtime === "claude-code") {
    // #4723: a token Claude's SessionStart hook recorded follows the conversation (launch, /clear, /resume), while the
    // status-line telemetry keeps the previous conversation's id once its feed stops. The hook's record wins over it.
    const resumeToken = sessionRow.resume_token?.trim() || null;
    if (resumeToken && hookRecordedToken(db, sessionRow.id)) {
      return { ok: true, result: { runtime, nativeId: resumeToken, nodeCwd } };
    }
    const contextSessionId = discoverClaudeContextSessionId(db, sessionRow.node_id, sourceSession);
    return {
      ok: true,
      result: { runtime, nativeId: contextSessionId ?? sessionRow.resume_token ?? null, nodeCwd },
    };
  }
  // Codex managed tmux seats persist the captured native thread id on the
  // sessions row after launch. Use it directly for image capture/fork.
  if (sessionRow.resume_token) {
    return { ok: true, result: { runtime, nativeId: sessionRow.resume_token, nodeCwd } };
  }
  // Codex external_cli seats may not have a sessions.resume_token; the
  // external_session_name on the binding row holds the native conversation id.
  const bindingRow = db
    .prepare("SELECT external_session_name, attachment_type FROM bindings WHERE node_id = ?")
    .get(sessionRow.node_id) as { external_session_name: string | null; attachment_type: string | null } | undefined;
  if (bindingRow?.attachment_type === "external_cli" && bindingRow.external_session_name) {
    return { ok: true, result: { runtime, nativeId: bindingRow.external_session_name, nodeCwd } };
  }
  return { ok: true, result: { runtime, nativeId: null, nodeCwd } };
}

/** The two records a Claude seat's conversation is discovered from, kept apart: its telemetry (context_usage.session_id)
 *  and its resume token (sessions.resume_token). discoverResumeToken prefers the first unless a hook recorded the
 *  second (#4723); a caller that must not pick one silently (#3218 item 2) compares them itself. Null when the session is unknown or not a Claude seat. */
export function discoverClaudeConversationRecords(db: Database.Database, sourceSession: string):
  { sessionName: string; nodeId: string; nodeCwd: string | null; telemetry: string | null; resumeToken: string | null } | null {
  const sessionName = savedSessionName(db, sourceSession);
  const sessionRow = db
    .prepare("SELECT node_id, resume_token FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1")
    .get(sessionName) as { node_id: string; resume_token: string | null } | undefined;
  if (!sessionRow) return null;
  const nodeRow = db.prepare("SELECT runtime, cwd FROM nodes WHERE id = ?").get(sessionRow.node_id) as
    { runtime: string | null; cwd: string | null } | undefined;
  if (nodeRow?.runtime !== "claude-code") return null;
  return {
    sessionName,
    nodeId: sessionRow.node_id,
    nodeCwd: nodeRow.cwd ?? null,
    // Diagnostic comparison keeps the raw record; it is not selected as current conversation authority.
    telemetry: discoverClaudeContextSessionId(db, sessionRow.node_id, sessionName, false),
    resumeToken: sessionRow.resume_token?.trim() || null,
  };
}

function hookRecordedToken(db: Database.Database, sessionId: string): boolean {
  try {
    const row = db.prepare("SELECT resume_provenance FROM sessions WHERE id = ?").get(sessionId) as
      { resume_provenance: string | null } | undefined;
    return row?.resume_provenance === "hook";
  } catch {
    // Older stores without the provenance column: no hook record to prefer.
    return false;
  }
}

function discoverClaudeContextSessionId(
  db: Database.Database,
  nodeId: string,
  sourceSession: string,
  requireCurrentOwner = true,
): string | null {
  try {
    const row = db
      .prepare(`
        SELECT session_id, session_name, occupant_generation
        FROM context_usage
        WHERE node_id = ?
        LIMIT 1
      `)
      .get(nodeId) as { session_id: string | null; session_name: string | null; occupant_generation?: string | null } | undefined;

    if (!row) return null;
    if (row.session_name && row.session_name !== sourceSession) return null;
    if (requireCurrentOwner && contextSampleOwnership(db, nodeId, { sessionId: row.session_id, sessionName: row.session_name,
      occupantGeneration: row.occupant_generation }) !== "current") return null;
    const nativeId = row.session_id?.trim();
    return nativeId ? nativeId : null;
  } catch {
    // Back-compat for minimal test DBs or older stores: fall back to the
    // persisted sessions.resume_token rather than making discovery fail.
    return null;
  }
}
