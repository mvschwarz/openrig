import { shellWord } from "../adapters/shell-quote.js";
import { isCommunityHarnessRuntime } from "./built-in-runtimes.js";
import { loadCommunityHarnessPreset } from "./community-harness-presets.js";

const POINTER = /\nYour rig's and seat's LEARNED\.md notes, with their paths:\n {2}rig context trace .*/;

/** A community harness takes no startup files, so it never gets the guidance that says where the seat's notes are
 *  (openrig-context-entry.md). Its identity message carries the command instead. `openshell-claude` and a
 *  `protocol: pi-rpc` preset do take those files. */
function lacksStartupGuidance(runtime: string): boolean {
  if (!isCommunityHarnessRuntime(runtime) || runtime === "openshell-claude") return false;
  const found = loadCommunityHarnessPreset(runtime);
  return !(found.ok && found.preset.protocol === "pi-rpc");
}

/** The identity message for a seat on `runtime`: with the notes pointer where it's needed, without it elsewhere. */
export function withSeatNotesPointer(identity: string, input: { runtime: string; rigName: string; sessionName: string }): string {
  const base = identity.replace(POINTER, "");
  if (!lacksStartupGuidance(input.runtime)) return base;
  // The seat folder is the session name before `@`, not the logical id.
  const seat = input.sessionName.split("@")[0];
  // A retained session name may hold spaces or other shell characters, so each value goes in as one word.
  return `${base}\nYour rig's and seat's LEARNED.md notes, with their paths:\n  rig context trace --rig ${shellWord(input.rigName)} --seat ${shellWord(seat!)} --name LEARNED.md`;
}
