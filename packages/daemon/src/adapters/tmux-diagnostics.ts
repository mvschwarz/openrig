// The tmux exec's deadline and the adapter's quick check, kept here with no side effects of their own so the adapter
// can read them without loading the exec (which binds node:child_process when it loads).
export const TMUX_EXEC_TIMEOUT_MS = 30_000;
// Read at each call, so a test can end a stalled client in a fraction of a second instead of waiting out the real deadline.
let execTimeoutMs = TMUX_EXEC_TIMEOUT_MS;
/** Test seam: replace the execution deadline, or restore the default with no argument. */
export function setTmuxExecTimeoutMs(ms: number = TMUX_EXEC_TIMEOUT_MS): void { execTimeoutMs = ms; }
/** The execution deadline each tmux client gets now (TMUX_EXEC_TIMEOUT_MS unless a test set another). */
export function tmuxExecTimeoutMs(): number { return execTimeoutMs; }

/** How long a cheap "does the server answer?" check waits (TmuxAdapter.answersWithin): 5 s, or a third of a shorter
 *  deadline a test set, so the check stays well inside one ordinary call's deadline. */
export const TMUX_ANSWER_CHECK_MS = 5_000;
export function tmuxAnswerCheckMs(): number { return Math.max(1, Math.min(TMUX_ANSWER_CHECK_MS, Math.ceil(execTimeoutMs / 3))); }

/** Set by the tmux exec on the error of a client it ended at its deadline: that deadline, in ms. */
export const TMUX_DEADLINE_MARK = "tmuxDeadlineMs";
/** Set by the tmux adapter on an error once a quick check confirmed the server doesn't answer: when, and why. */
export const TMUX_NOT_ANSWERING_MARK = "tmuxNotAnswering";

/** The input writes the tmux exec fences on their own client being alive (execArgvCommand). */
export const FENCED_WRITE_COMMANDS: ReadonlySet<string> = new Set(["paste-buffer", "send-keys"]);

/** The commands whose call the adapter may end early when its server doesn't answer: reads, the fenced writes and their
 *  buffer steps. Any other command (a launch, a kill, a respawn, a source-file) keeps its full deadline: ended early, it
 *  could still run whenever tmux answers again. */
export const EARLY_END_COMMANDS: ReadonlySet<string> = new Set([...FENCED_WRITE_COMMANDS, "load-buffer", "delete-buffer",
  "has-session", "list-sessions", "list-windows", "list-panes", "list-clients", "list-buffers", "display-message",
  "capture-pane", "show-options", "show-window-options", "show-environment", "show-buffer"]);

/** tmux didn't answer a client within its deadline, and the client was ended (the server may run its command later). */
export function isTmuxDeadlineError(error: unknown): boolean {
  return typeof (error as Record<string, unknown> | null)?.[TMUX_DEADLINE_MARK] === "number";
}

/** The server's not-answering record carried by an error: set when the adapter confirmed it (a deadline, then a quick
 *  check that got no answer) or refused a call while the server wasn't answering. Null for any other error. */
export function tmuxNotAnswering(error: unknown): { since: string; cause: string } | null {
  const mark = (error as Record<string, unknown> | null)?.[TMUX_NOT_ANSWERING_MARK] as { since?: unknown; cause?: unknown } | undefined;
  return mark && typeof mark.since === "string" && typeof mark.cause === "string" ? { since: mark.since, cause: mark.cause } : null;
}

/** Injected executors may retain exec's one-line command wrapper instead of stderr. */
export function tmuxDiagnosticStart(message: string): string {
  return message.replace(/^Command failed:[^\r\n]*\r?\n/, "");
}

/** stdout may contain pane text controlled by an agent. Only classify diagnostics. */
export function tmuxReportedError(error: unknown): unknown {
  const stderr = (error as { execStderr?: unknown } | null)?.execStderr;
  return typeof stderr === "string" ? new Error(stderr) : error;
}

export function isSessionAbsenceError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = tmuxDiagnosticStart(error.message).toLowerCase();
  return /^(?:session not found|can't find session|no current target|no sessions?)\b/.test(message);
}

/** An empty exit 1 is psmux has-session's answer for an absent session. */
export function isSilentPsmuxAbsence(error: unknown): boolean {
  const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown; signal?: unknown; killed?: boolean };
  return failure.code === 1 && failure.stdout === "" && failure.stderr === "" && !failure.signal && !failure.killed;
}

export function isPsmuxSessionAbsence(error: unknown): boolean {
  return isSilentPsmuxAbsence(error) || isSessionAbsenceError(tmuxReportedError(error));
}
