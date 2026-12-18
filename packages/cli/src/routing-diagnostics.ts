export interface RoutingFinding {
  kind: "state" | "dependency";
  seat: string;
  message: string;
}

function isRoutingFinding(value: unknown): value is RoutingFinding {
  if (!value || typeof value !== "object") return false;
  const { kind, seat, message } = value as Partial<RoutingFinding>;
  return (kind === "state" || kind === "dependency") && typeof seat === "string" && typeof message === "string";
}

export async function readRoutingDiagnostics(read: (path: string, timeoutMs: number) => Promise<unknown>, rigId?: string): Promise<RoutingFinding[] | null> {
  const query = rigId === undefined ? "" : "?" + new URLSearchParams({ rig: rigId });
  try {
    const result = await read(`/api/rigs/routing-diagnostics${query}`, 1_000);
    if (Array.isArray(result) && result.every(isRoutingFinding)) return result;
  } catch {
    // The daemon may be unavailable, too old, or slower than the diagnostic budget.
  }
  return null;
}

export function printRoutingDiagnostics(report: RoutingFinding[] | null, print: (line: string) => void): void {
  if (!report) {
    print("Routing diagnostics unavailable.");
    return;
  }
  print("Routing diagnostics:");
  if (report.length === 0) print("  No findings.");
  for (const { kind, seat, message } of report) print(`  [${kind}] ${seat}: ${message}`);
}
