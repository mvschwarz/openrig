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
