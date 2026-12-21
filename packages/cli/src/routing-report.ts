// #5017: the daemon's routing-dependency report (GET /api/routing-dependencies), read and shown by `rig down` and
// `rig doctor`. Report-only. Reading it never throws and is bounded in time: whatever happens to the report, the
// command it's part of does its own work, with its own output and exit code, exactly as it would without it. For
// `rig down` that is literal: a report that fails, times out, is partial or answers for something else prints nothing.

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

/** How long a command waits for the report before going on without it, body included. The daemon's worker deadline
 *  (850 ms) sits inside it. */
export const ROUTING_REPORT_TIMEOUT_MS = 1_000;
/** The largest report accepted, as serialized JSON. The daemon caps its own message at the same size. */
export const ROUTING_REPORT_MAX_BYTES = 1_048_576;

/** What a report must be about: the host, or one rig. A report for anything else isn't this request's answer. */
export type RoutingReportExpected = { scope: "host" } | { scope: "rig"; rigId: string };

const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function isFinding(value: unknown): value is RoutingFinding {
  if (!value || typeof value !== "object") return false;
  const f = value as Record<string, unknown>;
  return (f["kind"] === "state" || f["kind"] === "dependency") && isString(f["code"]) && isString(f["seat"])
    && isString(f["message"]) && (f["action"] === undefined || isString(f["action"]))
    && (f["seats"] === undefined || isStrings(f["seats"])) && (f["rows"] === undefined || isStrings(f["rows"]))
    && (f["count"] === undefined || (typeof f["count"] === "number" && Number.isFinite(f["count"])));
}

/** The report, or null when the body isn't one (an older daemon's error page, a truncated, oversized or foreign body),
 *  or, given `expected`, when it is a report about another scope or rig. */
export function parseRoutingReport(value: unknown, expected?: RoutingReportExpected): RoutingReport | null {
  if (!value || typeof value !== "object") return null;
  // UTF-8 bytes, as the daemon counts them, not UTF-16 string length. The HTTP read is already capped before parsing
  // (bounded-body.ts); this is the second line, for a report from any other source.
  let size: number;
  try { size = Buffer.byteLength(JSON.stringify(value), "utf8"); } catch { return null; }
  if (size > ROUTING_REPORT_MAX_BYTES) return null;
  const r = value as Record<string, unknown>;
  const findings: unknown = r["findings"];
  if ((r["scope"] !== "rig" && r["scope"] !== "host") || !Array.isArray(findings) || !findings.every(isFinding)
    || !isStrings(r["unavailable"]) || (r["rigId"] !== undefined && !isString(r["rigId"]))) return null;
  if (expected && (r["scope"] !== expected.scope || r["rigId"] !== (expected.scope === "rig" ? expected.rigId : undefined))) return null;
  return value as RoutingReport;
}

/** Reads the report through `read` (which returns the response body, or throws), bounded by `timeoutMs`. Never throws. */
export async function readRoutingReport(read: () => Promise<unknown>, timeoutMs = ROUTING_REPORT_TIMEOUT_MS,
  expected?: RoutingReportExpected): Promise<RoutingRead> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const body = await Promise.race([
      Promise.resolve().then(read),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs / 1000} s`)), timeoutMs); }),
    ]);
    const report = parseRoutingReport(body, expected);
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

/** Before `rig down` stops a rig: what still depends on its seats, on stderr, as the agent facts before it are. Only a
 *  complete report for this rig is shown. Anything else (an error, a timeout, an unreadable, partial or mismatched
 *  answer, a daemon without the report) prints nothing at all, so `rig down`'s output is what it is without the report.
 *  `rig doctor` is where a partial or failed report is shown. Never throws, never sets an exit code, never writes to
 *  stdout. */
export async function showRoutingBeforeDown(rigId: string, read: () => Promise<unknown>,
  timeoutMs = ROUTING_REPORT_TIMEOUT_MS): Promise<void> {
  try {
    const result = await readRoutingReport(read, timeoutMs, { scope: "rig", rigId });
    if (!result.ok || result.report.unavailable.length > 0) return;
    const lines = routingReportLines(result.report);
    if (lines.length === 0) return;
    console.error(`What depends on ${rigId}'s seats (report only; nothing is changed or rerouted):`);
    for (const line of lines) console.error(line);
  } catch { /* A report that can't be shown is never a reason to change the stop. */ }
}
