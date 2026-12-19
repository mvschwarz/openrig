// #5017: the daemon's routing-dependency report (GET /api/routing-dependencies), read and shown by `rig down` and
// `rig doctor`. Report-only. Reading it never throws and is bounded in time: whatever happens to the report, the
// command it's part of does its own work, with its own output and exit code, exactly as it would without it.

export interface RoutingFinding {
  kind: "state" | "dependency";
  code: string;
  seat: string;
  seats?: string[];
  message: string;
  action?: string;
  rows?: string[];
  count?: number;
}

export interface RoutingReport {
  scope: "rig" | "host";
  rigId?: string;
  findings: RoutingFinding[];
  unavailable: string[];
}

export type RoutingRead = { ok: true; report: RoutingReport } | { ok: false; why: string; notOffered?: true };

/** Thrown by a reader when the daemon has no such route (HTTP 404): a daemon older than the report, or one that doesn't
 *  know the rig. Not a failure, so nothing is said about it. */
export class RoutingReportNotOffered extends Error {
  constructor() { super("this daemon doesn't offer the routing report"); this.name = "RoutingReportNotOffered"; }
}

/** How long a command waits for the report before going on without it. */
export const ROUTING_REPORT_TIMEOUT_MS = 3_000;

const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function isFinding(value: unknown): value is RoutingFinding {
  if (!value || typeof value !== "object") return false;
  const f = value as Record<string, unknown>;
  return (f["kind"] === "state" || f["kind"] === "dependency") && isString(f["code"]) && isString(f["seat"])
    && isString(f["message"]) && (f["action"] === undefined || isString(f["action"]))
    && (f["seats"] === undefined || isStrings(f["seats"])) && (f["rows"] === undefined || isStrings(f["rows"]))
    && (f["count"] === undefined || typeof f["count"] === "number");
}

/** The report, or null when the body isn't one (an older daemon's error page, a truncated or foreign body). */
export function parseRoutingReport(value: unknown): RoutingReport | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  const findings: unknown = r["findings"];
  if ((r["scope"] !== "rig" && r["scope"] !== "host") || !Array.isArray(findings) || !findings.every(isFinding)
    || !isStrings(r["unavailable"])) return null;
  return value as RoutingReport;
}

/** Reads the report through `read` (which returns the response body, or throws), bounded by `timeoutMs`. Never throws. */
export async function readRoutingReport(read: () => Promise<unknown>, timeoutMs = ROUTING_REPORT_TIMEOUT_MS): Promise<RoutingRead> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const body = await Promise.race([
      Promise.resolve().then(read),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs / 1000} s`)), timeoutMs); }),
    ]);
    const report = parseRoutingReport(body);
    return report ? { ok: true, report } : { ok: false, why: "the daemon's answer wasn't a routing report" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const why = message.split("\n")[0]!.slice(0, 200) || "unknown error";
    return error instanceof RoutingReportNotOffered ? { ok: false, why, notOffered: true } : { ok: false, why };
  } finally {
    clearTimeout(timer);
  }
}

/** One line per finding, its possible action and rows indented under it, then any part that couldn't be read. */
export function routingReportLines(report: RoutingReport, indent = "  "): string[] {
  const lines: string[] = [];
  for (const finding of report.findings) {
    lines.push(`${indent}${finding.message}`);
    if (finding.action) lines.push(`${indent}  Possible action: ${finding.action}`);
    if (finding.rows?.length) {
      const more = (finding.count ?? finding.rows.length) > finding.rows.length ? `, and ${(finding.count ?? 0) - finding.rows.length} more` : "";
      lines.push(`${indent}  Rows: ${finding.rows.join(", ")}${more}`);
    }
  }
  if (report.unavailable.length) lines.push(`${indent}Not checked (couldn't be read): ${report.unavailable.join(", ")}.`);
  return lines;
}

/** Before `rig down` stops a rig: what still depends on its seats, on stderr, as the agent facts before it are. Prints
 *  nothing when nothing depends on them or the daemon doesn't offer the report; one line when the report failed (an
 *  error, a timeout, an unreadable answer). Never throws, never sets an exit code, never writes to stdout. */
export async function showRoutingBeforeDown(rigId: string, read: () => Promise<unknown>,
  timeoutMs = ROUTING_REPORT_TIMEOUT_MS): Promise<void> {
  try {
    const result = await readRoutingReport(read, timeoutMs);
    if (!result.ok) {
      if (!result.notOffered) console.error(`Routing check unavailable (${result.why}); rig down goes ahead as usual.`);
      return;
    }
    const lines = routingReportLines(result.report);
    if (lines.length === 0) return;
    console.error(`What depends on ${rigId}'s seats (report only; nothing is changed or rerouted):`);
    for (const line of lines) console.error(line);
  } catch { /* A report that can't be shown is never a reason to change the stop. */ }
}
