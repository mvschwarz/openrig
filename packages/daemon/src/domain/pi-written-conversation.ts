import fs from "node:fs";
import type Database from "better-sqlite3";
import { validateResumeToken } from "./resume-token-validation.js";

/** The Pi adapter's sidecar read (PiRuntimeAdapter.readRunnerSidecar). */
export interface PiRunnerSidecarReader {
  readRunnerSidecar(sessionName: string): { state: { launchId?: string; sessionFile?: string } | null };
}

/**
 * #5224: the session file a built-in Pi occupant wrote although OpenRig stored no resume token for it. Pi writes its file
 * at its first user message, and the runner then announces it until the daemon keeps it; a reboot while the daemon
 * couldn't take that announcement leaves a written conversation with no token.
 *
 * Positive evidence only, tied to this exact session: the seat's runner sidecar names a launch whose run grant was issued
 * for this session (the grant's run is the sidecar's launchId), and the session file it names is a file on disk. Anything
 * else returns null and leaves the restore's own rule in place: a token already stored, a pi-rpc community harness or OMP,
 * no sidecar, a sidecar from another launch, no grant (run-bound reporting wasn't issued), or a file that is missing or
 * can't be read.
 */
export function piWrittenConversation(
  db: Database.Database,
  /** The Pi runtime adapter (any adapter without the sidecar read is no evidence). */
  reader: unknown,
  occupant: { id: string; nodeId: string; sessionName: string | null; runtime: string | null; communityHarness?: string | null; resumeToken?: string | null },
  isFile: (path: string) => boolean = regularFile,
): string | null {
  const sidecar = reader as Partial<PiRunnerSidecarReader> | undefined;
  if (occupant.runtime !== "pi" || occupant.communityHarness || occupant.resumeToken?.trim() || !occupant.sessionName
    || typeof sidecar?.readRunnerSidecar !== "function") return null;
  let state: { launchId?: string; sessionFile?: string } | null;
  try { state = sidecar.readRunnerSidecar(occupant.sessionName).state; } catch { return null; }
  const validation = validateResumeToken("pi", state?.sessionFile);
  if (!state?.launchId || !validation.ok) return null;
  let grants: Array<{ node_id: string; session_id: string | null }>;
  try {
    grants = db.prepare("SELECT node_id, session_id FROM activity_grants WHERE run_id = ?").all(state.launchId) as typeof grants;
  } catch { return null; }
  // A reissued grant keeps its run, so every grant for this run must name this seat's session.
  if (grants.length === 0 || grants.some(grant => grant.node_id !== occupant.nodeId || grant.session_id !== occupant.id)) return null;
  return isFile(validation.token) ? validation.token : null;
}

/** The same check for a recorded session row, as the restore-check and plan-preview forecasts hold it: the row's seat and
 *  name are read by its id; its token is the one the forecast reads (the snapshot's, or the live row's). */
export function piWrittenConversationOfRow(
  db: Database.Database,
  reader: unknown,
  row: { id: string; resumeToken?: string | null; communityHarness?: string | null },
  runtime: string | null,
): string | null {
  if (runtime !== "pi") return null;
  let recorded: { node_id: string; session_name: string } | undefined;
  try {
    recorded = db.prepare("SELECT node_id, session_name FROM sessions WHERE id = ?").get(row.id) as typeof recorded;
  } catch { return null; }
  return recorded ? piWrittenConversation(db, reader, { ...row, nodeId: recorded.node_id, sessionName: recorded.session_name, runtime }) : null;
}

/** The plan preview's form (buildRestorePlanPreview's writtenConversation), read through the daemon's Pi adapter. */
export function piWrittenConversationForecast(db: Database.Database, adapters: Record<string, unknown> | undefined) {
  const reader = adapters?.["pi"];
  return (row: { id: string; resumeToken?: string | null; communityHarness?: string | null }, runtime: string | null): boolean =>
    piWrittenConversationOfRow(db, reader, row, runtime) !== null;
}

/** Only a clean stat of a regular file counts: a missing file and a read error both leave the restore's own rule. */
function regularFile(path: string): boolean {
  try { return fs.statSync(path).isFile(); } catch { return false; }
}
