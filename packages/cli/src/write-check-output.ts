// What the CLI prints for the daemon's optional write check (queue.write_check): a refusal as one line naming the daemon
// that refused and why, and a check that failed open as an advisory line, so neither stays inside a JSON body.

const REFUSAL_CODES = new Set(["write_check_refused", "write_check_recursion_limit", "write_check_input_too_large"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The line a write-check refusal prints ("refused by the write check on <host>: <reason>", or the limit's own words), or
 *  null when the answer isn't one. A refusal carried inside a remote answer (`remote`, `data`) is read too. */
export function writeCheckRefusalLine(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const error = body.error;
  if (typeof error === "string" && REFUSAL_CODES.has(error)) {
    if (error === "write_check_refused") {
      const host = typeof body.refusedBy === "string" && body.refusedBy ? body.refusedBy : "the daemon";
      const reason = typeof body.reason === "string" ? body.reason : "";
      return `refused by the write check on ${host}${reason ? `: ${reason}` : ""}`;
    }
    return typeof body.message === "string" && body.message ? body.message : error;
  }
  for (const nested of [body.remote, body.data]) {
    const line = writeCheckRefusalLine(nested);
    if (line) return line;
  }
  return null;
}

/** The advisory lines of write checks that failed open (this daemon's and any carried from another host), each naming its
 *  host in its own words. */
export function writeCheckAdvisoryLines(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.advisories)) return [];
  return body.advisories
    .filter((a): a is Record<string, unknown> => isRecord(a) && a.code === "write_check_failed_open" && typeof a.message === "string")
    .map((a) => `Advisory: ${String(a.message)}`);
}
