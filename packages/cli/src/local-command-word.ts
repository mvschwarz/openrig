import { powershellQuote } from "@openrig/daemon/windows-launch";
import { shellWord } from "./cross-host-executor.js";

/** A literal argument in a command printed for the operator's local shell. */
export function localCommandWord(value: string): string {
  if (process.platform !== "win32") return shellWord(value);
  // PowerShell treats leading @ as a splat and commas as an array separator.
  return /^[A-Za-z0-9_.:/-][A-Za-z0-9_@%+=:./-]*$/.test(value) ? value : powershellQuote(value);
}
