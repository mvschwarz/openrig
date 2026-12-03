import { windowsPowerShell } from "./windows-executables.js";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { parseWindowsProcesses, windowsCensusArgs } from "../../assets/plugins/openrig/hooks/scripts/windows-runtime.cjs";
export { parseWindowsProcesses };

export type { WindowsProcessRow } from "../../assets/plugins/openrig/hooks/scripts/windows-runtime.cjs";
import type { WindowsProcessRow } from "../../assets/plugins/openrig/hooks/scripts/windows-runtime.cjs";
const exec = promisify(execFile);
const CENSUS_TIMEOUT_MS = 5000;

/** The same CIM creation stamp as the census, without requiring readable argv.
 * Lifecycle reservations need one exact PID synchronously, never an empty-table fallback. */
export function readWindowsProcessStartToken(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const script = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; "
    + `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop; `
    + "if($p -and $p.CreationDate){[Console]::Write($p.CreationDate.ToUniversalTime().ToString('o'))}";
  try {
    const stamp = execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script,"utf16le").toString("base64")],
      { encoding: "utf8", windowsHide: true, timeout: CENSUS_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return stamp && Number.isFinite(Date.parse(stamp)) ? `windows:${stamp}` : undefined;
  } catch { return undefined; }
}

/** Reject a failed query rather than caching a successful empty census. */
export async function readWindowsProcessesStrict(run = exec): Promise<WindowsProcessRow[]> {
  let stdout: string;
  try {
    ({ stdout } = await run(windowsPowerShell(),
      windowsCensusArgs(),
      { encoding: "utf8", windowsHide: true, timeout: CENSUS_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }));
  } catch (error) {
    if (error instanceof Error && "killed" in error && error.killed === true
      && "code" in error && error.code === null && "signal" in error && error.signal === "SIGTERM") {
      error.message = `Windows process census timed out after ${CENSUS_TIMEOUT_MS}ms`;
    }
    throw error;
  }
  return parseWindowsProcesses(stdout);
}
