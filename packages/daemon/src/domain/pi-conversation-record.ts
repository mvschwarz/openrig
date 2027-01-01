import { execFileSync } from "node:child_process";
import fs from "node:fs";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import type { PiRunnerState } from "../adapters/pi-runner-protocol.js";
import { piWrittenConversationForecast } from "./pi-written-conversation.js";
import { SessionRegistry } from "./session-registry.js";

export type PiConversationAnswer = "known-unused" | "used" | "unknown";

/** The session row a caller is deciding about; this module never chooses one. */
export interface PiConversationOccupant {
  id: string;
  nodeId: string;
  sessionName: string | null;
  runtime: string | null;
  communityHarness?: string | null;
  resumeToken?: string | null;
}

/** The words of a running process's command line, or null when no process has that pid. Throws when it can't tell. */
export type CommandLineReader = (pid: number) => string[] | null;

interface SidecarRead { state: PiRunnerState | null; sessionsDir: string }

/**
 * #5224: whether a Pi launch ever had a conversation, from the final record its runner wrote on a clean stop.
 *
 * "known-unused" needs positive evidence for every condition: the record was written by the runner of the launch the
 * sidecar names, for this node's current occupant, the launch's run grant was issued for this session row, no session
 * file or stored token exists, no account switch is open and that runner has exited. A read error, a missing piece or a
 * mismatch answers "unknown".
 */
export function conversationKnownUnused(
  db: Database.Database,
  /** The Pi runtime adapter (an adapter without the sidecar read answers "unknown"). */
  reader: unknown,
  occupant: PiConversationOccupant,
  commandLineOf: CommandLineReader = processCommandLine,
): PiConversationAnswer {
  try {
    return answer(db, reader, occupant, commandLineOf);
  } catch {
    return "unknown";
  }
}

function answer(
  db: Database.Database,
  reader: unknown,
  occupant: PiConversationOccupant,
  commandLineOf: CommandLineReader,
): PiConversationAnswer {
  const sidecar = reader as { readRunnerSidecar?: (sessionName: string) => SidecarRead } | undefined;
  if (occupant.runtime !== "pi" || occupant.communityHarness || !occupant.sessionName
    || typeof sidecar?.readRunnerSidecar !== "function") return "unknown";
  const { state, sessionsDir } = sidecar.readRunnerSidecar(occupant.sessionName);
  if (!state?.launchId) return "unknown";

  // A reissued grant keeps its run, so every grant for this run must name this seat's session.
  const grants = db.prepare("SELECT node_id, session_id FROM activity_grants WHERE run_id = ?")
    .all(state.launchId) as Array<{ node_id: string; session_id: string | null }>;
  if (grants.length === 0 || grants.some((g) => g.node_id !== occupant.nodeId || g.session_id !== occupant.id)) return "unknown";

  const announced = state.sessionFile;
  if (announced && exists(announced)) return "used";

  const final = state.final;
  const generation = new SessionRegistry(db).currentOccupantTenure(occupant.nodeId)?.generationUuid;
  if (!final || !generation || final.launchId !== state.launchId || final.generation !== generation) return "unknown";
  if (final.outcome === "used" || final.origin === "resume" || final.origin === "fork") return "used";
  if (final.origin !== "fresh" || final.outcome !== "unused") return "unknown";

  // The token is read again from the row: the caller may hold a snapshot taken before it was stored.
  const row = db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(occupant.id) as
    { resume_token: string | null } | undefined;
  if (!row || row.resume_token?.trim() || occupant.resumeToken?.trim()) return "unknown";
  if (!announced || holdsFile(sessionsDir)) return "unknown";
  const switching = db.prepare("SELECT 1 FROM seat_runtime_switches WHERE node_id = ? AND phase IN ('preparing', 'confirmed')")
    .get(occupant.nodeId);
  if (switching) return "unknown";
  if (runnerStillRunning(final.runnerPid, state.launchId, commandLineOf)) return "unknown";
  return "known-unused";
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Only ENOENT means absent; any other failure is thrown, and reads "unknown". */
function exists(path: string): boolean {
  try {
    fs.statSync(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Whether the folder holds anything but folders, at any depth. */
function holdsFile(dir: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  return entries.some((entry) => !entry.isDirectory() || holdsFile(nodePath.join(dir, entry.name)));
}

/** A reused pid isn't the runner: it counts only while its command line carries this launch's id. */
function runnerStillRunning(pid: number, launchId: string, commandLineOf: CommandLineReader): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  const words = commandLineOf(pid);
  return words !== null && words.some((word, i) => word === "--launch-id" && words[i + 1] === launchId);
}

function processCommandLine(pid: number): string[] | null {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return null;
    throw error;
  }
  return process.platform === "linux"
    ? fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")
    : execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000 }).trim().split(/\s+/);
}

export interface PiRestoreForecast {
  /** Restore resumes the session file Pi wrote, though no token was recorded (pi-written-conversation.ts). */
  written: boolean;
  /** The conversation record's answer, for a built-in Pi seat restore stops on; null when there is none to state. */
  record: PiConversationAnswer | null;
}

const RECORD_WORDS: Record<PiConversationAnswer, string> = { "known-unused": "unused", used: "used", unknown: "unknown" };

/** The line a report adds. It states the record and says nothing about what restore will do. */
export function conversationRecordLine(record: PiConversationAnswer): string {
  return `Conversation record: ${RECORD_WORDS[record]}.`;
}

/**
 * Both answers a report needs about a session row, so no caller can ask one without the other. The row's seat and name
 * are read by its id; its token is the one the report holds (the snapshot's, or the live row's).
 */
export function piRestoreForecast(db: Database.Database, adapters: Record<string, unknown> | undefined) {
  const written = piWrittenConversationForecast(db, adapters);
  return (row: { id: string; resumeToken?: string | null; communityHarness?: string | null }, runtime: string | null): PiRestoreForecast => {
    if (written(row, runtime)) return { written: true, record: null };
    if (runtime !== "pi" || row.communityHarness) return { written: false, record: null };
    let recorded: { node_id: string; session_name: string } | undefined;
    try {
      recorded = db.prepare("SELECT node_id, session_name FROM sessions WHERE id = ?").get(row.id) as typeof recorded;
    } catch {
      return { written: false, record: "unknown" };
    }
    return { written: false, record: recorded
      ? conversationKnownUnused(db, adapters?.["pi"], { ...row, nodeId: recorded.node_id, sessionName: recorded.session_name, runtime })
      : "unknown" };
  };
}
