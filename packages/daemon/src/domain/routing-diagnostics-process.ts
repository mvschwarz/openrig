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
let running = false;

export async function runRoutingDiagnostics(filename: string, rigId: string | undefined, requestSignal: AbortSignal):
Promise<RoutingFinding[] | null> {
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  // Optional work has one slot and no backlog. Keep the slot until the process
  // exits, including when a native SQLite call has to be killed.
  if (running || signal.aborted || !filename || filename === ":memory:") return null;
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
    running = true;
    child.once("message", (result: RoutingFinding[]) => { report = result; });
    child.on("error", () => resolve(null));
    child.once("close", (code) => {
      running = false;
      resolve(code === 0 && !signal.aborted ? report : null);
    });
    child.send({ filename, rigId, selfHostId: getSelfHostId() } satisfies RoutingDiagnosticRequest, (error) => {
      if (error) child.kill("SIGKILL");
    });
  });
}
