// #4474 — which Codex thread a seat's Codex process runs, kept in OpenRig's own store.
//
// Codex's rolling `logs_N.sqlite` is the only place that joins a pid to its thread, and Codex prunes it by size and age:
// an idle process writes no thread rows, so after a few hours of fleet activity its join answers nothing. OpenRig
// launched the seat, so it keeps the binding itself (`sessions.codex_thread`): written when a resume launch names the
// thread, and whenever a start-time-gated log join resolves one it doesn't name (a /new or /resume inside the process).
// The current logs come first; the record answers only when they hold no row for the process at all. It applies only to
// the process it names (pid and start time), so a relaunch or a reused pid never reads it.
import type { CodexCaptureDiagnostic, CodexCaptureReporter } from "./codex-thread-id.js";

export interface CodexThreadRecord {
  pid: number;
  /** The process's start time as the process census reports it (`ps lstart`), the reuse guard. */
  startedAt: string;
  threadId: string;
  /** `launch`: a resume launch named it and its own records proved it; `logs`: a gated log join resolved it. */
  by: "launch" | "logs";
  recordedAt: string;
}

export interface CodexThreadRecordStore {
  /** The record for this process on any of the node's session rows, or null. */
  codexThreadOfProcess(nodeId: string, process: { pid: number; startedAt: string }): CodexThreadRecord | null;
  /** Record the binding on the session row the process was observed for. */
  recordCodexThread(sessionId: string, record: Omit<CodexThreadRecord, "recordedAt">): void;
}

export function parseCodexThreadRecord(json: string | null | undefined): CodexThreadRecord | null {
  try {
    const value = JSON.parse(json ?? "null") as Partial<CodexThreadRecord> | null;
    if (!value || !Number.isInteger(value.pid) || typeof value.startedAt !== "string" || !value.startedAt
      || typeof value.threadId !== "string" || !value.threadId) return null;
    return { pid: value.pid!, startedAt: value.startedAt, threadId: value.threadId, by: value.by === "launch" ? "launch" : "logs",
      recordedAt: typeof value.recordedAt === "string" ? value.recordedAt : "" };
  } catch { return null; }
}

/** What one start-time-gated log read of a process found. */
export interface CodexLogRead {
  thread?: string;
  /** Why it named no thread. Only a plain `no_log_row` miss (Codex pruned the rows, or never wrote any), read completely, lets the record answer. */
  reason?: CodexCaptureDiagnostic["reason"];
  /** False when the read detected incompleteness: a thread it names is used but not recorded. */
  complete?: boolean;
}

/**
 * A seat's Codex thread for one process, current logs first. The gated log join is read every time; a thread it resolves
 * is the answer and replaces a record that names another. The seat's record of that exact process answers only a plain
 * `no_log_row` miss read completely: ambiguous, unreadable or incompletely discovered logs are never turned into an answer by the record. A record another capture
 * made while this read awaited came from a later read: it stands, unreplaced, and is the answer.
 */
export async function readCurrentCodexThread(
  nodeId: string,
  sessionId: string,
  process: { pid: number; startedAt: string },
  readLogs: () => Promise<CodexLogRead> | CodexLogRead,
  store: CodexThreadRecordStore,
): Promise<{ thread?: string; by?: "logs" | "record" }> {
  const before = store.codexThreadOfProcess(nodeId, process);
  const read = await readLogs();
  const after = store.codexThreadOfProcess(nodeId, process);   // same tick as the write below: nothing interleaves
  const meanwhile = after && (after.threadId !== before?.threadId || after.recordedAt !== before?.recordedAt) ? after : null;
  if (read.thread) {
    if (meanwhile && meanwhile.threadId !== read.thread) return { thread: meanwhile.threadId, by: "record" };
    if (after?.threadId !== read.thread && read.complete !== false) {
      try { store.recordCodexThread(sessionId, { ...process, threadId: read.thread, by: "logs" }); } catch { /* best-effort */ }
    }
    return { thread: read.thread, by: "logs" };
  }
  return read.reason === "no_log_row" && read.complete !== false && after ? { thread: after.threadId, by: "record" } : {};
}

/** `readCurrentCodexThread` over a reader that reports its miss: the miss reaches `report` only when no thread is the answer. */
export async function readCurrentCodexThreadId(
  nodeId: string,
  sessionId: string,
  process: { pid: number; startedAt: string },
  readLogs: (report: CodexCaptureReporter) => Promise<string | undefined> | string | undefined,
  store: CodexThreadRecordStore,
  report?: CodexCaptureReporter,
): Promise<string | undefined> {
  const misses: CodexCaptureDiagnostic[] = [];
  const current = await readCurrentCodexThread(nodeId, sessionId, process, async () => {
    const thread = await readLogs((miss) => misses.push(miss));
    return thread ? { thread } : { reason: misses.at(-1)?.reason };
  }, store);
  if (!current.thread) for (const miss of misses) report?.(miss);
  return current.thread;
}
