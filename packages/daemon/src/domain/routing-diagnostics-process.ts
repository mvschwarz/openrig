import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getSelfHostId } from "./hosts/fanout-contract.js";
import type { RoutingFinding } from "./routing-diagnostics.js";

export interface RoutingDiagnosticRequest {
  filename: string;
  rigId?: string;
  selfHostId: string | null;
}

// Leave time for the response to make it back before the CLI's one-second timeout.
const REQUEST_TIMEOUT_MS = 850;
const running = new Set<"host" | "rig">();

export async function runRoutingDiagnostics(filename: string, rigId: string | undefined, requestSignal: AbortSignal):
Promise<RoutingFinding[] | null> {
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  // Reserve one slot for pre-stop reports and one for host inspection, with
  // no backlog. Hold each slot until its child exits, even after cancellation.
  const scope = rigId === undefined ? "host" : "rig";
  if (running.has(scope) || signal.aborted || !filename || filename === ":memory:") return null;
  const compiled = new URL("./routing-diagnostics-reader.js", import.meta.url);
  const inSource = !existsSync(fileURLToPath(compiled));
  const entry = inSource ? new URL("./routing-diagnostics-reader.ts", import.meta.url) : compiled;
  const loader = inSource ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] : [];
  return new Promise((resolve) => {
    let report: RoutingFinding[] | null = null;
    const child = spawn(process.execPath, [...loader, fileURLToPath(entry)], {
      signal,
      killSignal: "SIGKILL",
      windowsHide: true,
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    running.add(scope);
    child.once("message", (result: RoutingFinding[]) => { report = result; });
    child.on("error", () => resolve(null));
    child.once("close", (code) => {
      running.delete(scope);
      resolve(code === 0 && !signal.aborted ? report : null);
    });
    child.send({ filename, rigId, selfHostId: getSelfHostId() } satisfies RoutingDiagnosticRequest, (error) => {
      if (error) child.kill("SIGKILL");
    });
  });
}
