import { powershellQuote } from "@openrig/daemon/windows-launch";
import { shellQuote } from "./cross-host-executor.js";

export function quoteQueueRecoveryValue(value: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? powershellQuote(value) : shellQuote(value);
}

/** A command for the operator's local shell that sets one environment variable for this invocation only. */
export function withLocalEnv(name: string, value: string, command: string, platform: NodeJS.Platform = process.platform): string {
  const quote = quoteQueueRecoveryValue(value, platform);
  if (platform !== "win32") return `${name}=${quote} ${command}`;
  // Restore the caller's value even when the command fails.
  return `& { $openrigPrevious = [Environment]::GetEnvironmentVariable('${name}', 'Process'); try { $env:${name} = ${quote}; ${command} } finally { [Environment]::SetEnvironmentVariable('${name}', $openrigPrevious, 'Process') } }`;
}

/** A read-only reconciliation command for the operator's local shell. */
export function queueRecoveryCommand(id: string, url?: string, platform: NodeJS.Platform = process.platform): string {
  const show = `rig queue show ${quoteQueueRecoveryValue(id, platform)} --full --json`;
  return url ? withLocalEnv("OPENRIG_URL", url, show, platform) : show;
}
