// #4474 — which Codex thread a seat's Codex process runs, kept in OpenRig's own store.
//
// Codex's rolling `logs_N.sqlite` is the only place that joins a pid to its thread, and Codex prunes it by size and age:
// an idle process writes no thread rows, so after a few hours of fleet activity its join answers nothing. OpenRig
// launched the seat, so it keeps the binding itself (`sessions.codex_thread`) and reads it as the answer: written when a
// resume launch names the thread, otherwise the first time a start-time-gated log join resolves it. Only the resume
// refresher's periodic capture moves it, when Codex switches conversation inside the process (/new, /resume). The record
// applies only to the process it names (pid and start time), so a relaunch or a reused pid never reads it.
import type { CodexCaptureReporter } from "./codex-thread-id.js";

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

/**
 * A seat's Codex thread for one process: this seat's record of that exact process when there is one, with no log read.
 * Only a process with no record yet reads the gated log join, once, and records what it names on the observed session row;
 * a record another capture made during that read stands and is the answer.
 */
export async function readRecordedCodexThread(
  nodeId: string,
  sessionId: string,
  process: { pid: number; startedAt: string },
  readLogs: (report?: CodexCaptureReporter) => Promise<string | undefined> | string | undefined,
  store: CodexThreadRecordStore,
  report?: CodexCaptureReporter,
): Promise<string | undefined> {
  const recorded = store.codexThreadOfProcess(nodeId, process);
  if (recorded) return recorded.threadId;
  const logged = await readLogs(report);
  const meanwhile = store.codexThreadOfProcess(nodeId, process);   // same tick as the write: nothing interleaves
  if (meanwhile) return meanwhile.threadId;
  if (logged) try { store.recordCodexThread(sessionId, { ...process, threadId: logged, by: "logs" }); } catch { /* best-effort */ }
  return logged;
}
