import { powershellQuote } from "@openrig/daemon/windows-launch";
import { shellQuote, shellWord } from "./cross-host-executor.js";

export function quoteQueueRecoveryValue(value: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? powershellQuote(value) : shellQuote(value);
}

/** One argument for the operator's local shell, left bare when that shell reads it as itself. */
export function queueCommandWord(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return shellWord(value);
  // A leading @ would splat and a comma would make an array, so those words are quoted.
  return /^[A-Za-z0-9_.:/-][A-Za-z0-9_@%+=:./-]*$/.test(value) ? value : powershellQuote(value);
}

/** A command for the operator's local shell that sets one environment variable for this invocation only. */
export function withLocalEnv(
  name: string,
  value: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
  quotePosix: (value: string) => string = shellWord,
): string {
  if (platform !== "win32") return `${name}=${quotePosix(value)} ${command}`;
  // Restore the caller's value even when the command fails.
  return `& { $openrigPrevious = [Environment]::GetEnvironmentVariable('${name}', 'Process'); try { $env:${name} = ${powershellQuote(value)}; ${command} } finally { [Environment]::SetEnvironmentVariable('${name}', $openrigPrevious, 'Process') } }`;
}

/** A read-only reconciliation command for the operator's local shell. */
export function queueRecoveryCommand(id: string, url?: string, platform: NodeJS.Platform = process.platform): string {
  const show = `rig queue show ${quoteQueueRecoveryValue(id, platform)} --full --json`;
  return url ? withLocalEnv("OPENRIG_URL", url, show, platform) : show;
}
