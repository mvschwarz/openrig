import { powershellQuote } from "../adapters/windows-launch.js";
import { windowsPowerShell } from "./windows-executables.js";
import { resolve, isAbsolute, basename } from "node:path";
import { shellQuote } from "../adapters/shell-quote.js";
import { getOpenRigHome } from "../openrig-compat.js";

// Single source of truth for whether the OpenRig-managed Claude activity-relay hooks can be
// DELIVERED, and which events to inject. Consumed by BOTH the ClaudeCodeAdapter reconcile (to
// gate enable) AND rigspec-preflight (to warn) — one validation + one manifest parser, so the
// two seams cannot drift. The event COMMANDS are constructed by the adapter (absolute, shell-
// quoted); this module also owns the instance-scoped relay destination.

/** Instance-owned copy: independent of project cleanup and installed package replacement. */
export const CLAUDE_ACTIVITY_RELAY_RELATIVE_PATH = "state/claude-activity-hooks/activity-relay.cjs";

export function claudeActivityRelayPath(openrigHome = getOpenRigHome()): string {
  return resolve(openrigHome, CLAUDE_ACTIVITY_RELAY_RELATIVE_PATH);
}

/** The `type` of the shipped runtime_resource that selects managed Claude activity hooks. */
export const CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE = "claude_activity_hooks";

/** Minimal read surface (satisfied by both the adapter fs ops and the preflight fs ops). */
export interface ActivityHookFsRead {
  exists(path: string): boolean;
  readFile(path: string): string;
}

export interface ActivityRelayEvent {
  event: string;
  timeout?: number;
}

export interface ActivityHookDelivery {
  /** The relay asset source is present. */
  relaySourceOk: boolean;
  /** Relay events derived from the canonical claude.json manifest (compaction excluded). */
  events: ActivityRelayEvent[];
  /** Enable is deliverable: relay source present AND >= 1 relay event derived. */
  deliverable: boolean;
}

/**
 * Validate the delivery inputs: the relay source is present AND the canonical manifest yields
 * a nonempty relay event set. This is the ONE gate — both the adapter (before any strip/copy/
 * write) and preflight (to warn) call it with the same asset-path inputs.
 */
export function validateClaudeActivityHookDelivery(
  fs: ActivityHookFsRead,
  relayPath: string | null | undefined,
  manifestPath: string | null | undefined,
): ActivityHookDelivery {
  const relaySourceOk = !!relayPath && fs.exists(relayPath);
  const events = deriveRelayEvents(fs, manifestPath);
  return { relaySourceOk, events, deliverable: relaySourceOk && events.length > 0 };
}

/**
 * Relay event vocabulary DERIVED from the canonical claude.json manifest: the events whose
 * group invokes activity-relay.cjs (compaction/bridge groups excluded), with each event's
 * declared timeout. Empty when the manifest is absent / unreadable / non-object / has no
 * relay-backed events.
 */
export function deriveRelayEvents(fs: ActivityHookFsRead, manifestPath: string | null | undefined): ActivityRelayEvent[] {
  if (!manifestPath || !fs.exists(manifestPath)) return [];
  let manifest: unknown;
  try { manifest = JSON.parse(fs.readFile(manifestPath)); } catch { return []; }
  const hooks = isPlainObject(manifest) && isPlainObject(manifest["hooks"]) ? (manifest["hooks"] as Record<string, unknown>) : {};
  const out: ActivityRelayEvent[] = [];
  const seen = new Set<string>();
  for (const [event, groups] of Object.entries(hooks)) {
    if (seen.has(event) || !Array.isArray(groups)) continue;
    for (const group of groups as unknown[]) {
      if (!isPlainObject(group) || !Array.isArray(group["hooks"])) continue;
      const relay = (group["hooks"] as unknown[]).find((h) => {
        const c = isPlainObject(h) && typeof h["command"] === "string" ? (h["command"] as string) : "";
        return c.includes("activity-relay.cjs");
      });
      if (relay) {
        const t = isPlainObject(relay) ? relay["timeout"] : undefined;
        out.push({ event, timeout: typeof t === "number" ? t : undefined });
        seen.add(event);
        break;
      }
    }
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Finite Node-command grammar: canonical POSIX quotes, literal unquoted words,
 * or Windows PowerShell's call operator with single-quoted literal arguments.
 * Shell expansion/operators and wrappers remain user-owned, never managed commands. */
export function parseManagedClaudeNodeCommand(command: string): { executable: string; args: string[] } | null {
  if (/[\r\n]/.test(command)) return null;
  if (process.platform === "win32" && command.startsWith(windowsPowerShell(process.env, "shell-bootstrap") + " -NoProfile -NonInteractive -EncodedCommand ")) {
    const encoded = command.slice((windowsPowerShell(process.env, "shell-bootstrap") + " -NoProfile -NonInteractive -EncodedCommand ").length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded || bytes.length % 2 !== 0) return null;
    command = bytes.toString("utf16le");
    if (/[\r\n\0]/.test(command) || !command.startsWith("& ")) return null;
  }
  if (process.platform === "win32" && command.trim().startsWith("&")) {
    const text = command.trim().replace(/^exec[ \t]+/, "");
    const token = "'(?:[^']|'')*'";
    if (!new RegExp(`^&[ \\t]+${token}(?:[ \\t]+${token})+$`).test(text)) return null;
    const words = text.slice(1).match(new RegExp(token, "g"))!;
    command = words.map(word => shellQuote(word.slice(1, -1).replaceAll("''", "'"))).join(" ");
  }
  const literal = process.platform === "win32" ? /[-A-Za-z0-9_./:@%+=,][-A-Za-z0-9_./:@%+=,~]*/.source : /[-A-Za-z0-9_./:@%+=,]+/.source;
  const token = `'(?:[^']|'"'"')*'|${literal}`;
  const text = command.trim().replace(/^exec[ \t]+/, "");
  if (!new RegExp(`^(?:${token})(?:[ \t]+(?:${token}))+$`).test(text)) return null;
  const tokens = text.match(new RegExp(token, "g"))!;
  const decoded = tokens.map(token => token.startsWith("'") ? token.slice(1, -1).split(`'"'"'`).join("'") : token);
  if (tokens.some((token, i) => token.startsWith("'") && shellQuote(decoded[i]!) !== token)) return null;
  const executable = decoded[0]!;
  if (executable !== "node" && (!isAbsolute(executable) || !/^node(?:\.exe)?$/i.test(basename(executable)))) return null;
  return { executable, args: decoded.slice(1) };
}

/** The Node command OpenRig generates for a managed Claude setting (the status line collector, the activity relay):
 *  the pinned interpreter and literal arguments, encoded for PowerShell on Windows or quoted for POSIX sh. `exec` lets `sh -c` become Node instead of waiting on it
 *  (dash keeps the shell otherwise, #3416); the matchers still own the shape without it. */
export function managedClaudeNodeCommand(executable: string, ...args: string[]): string {
  return renderManagedClaudeNodeCommand(process.platform, executable, ...args);
}

export function renderManagedClaudeNodeCommand(platform: NodeJS.Platform, executable: string, ...args: string[]): string {
  const quotedArgs = args.map(shellQuote).join(" ");
  const pinned = `${shellQuote(executable)} ${quotedArgs}`;
  if (platform === "win32") {
    const node = parseManagedClaudeNodeCommand(pinned) ? executable : "node";
    const call = "& " + [node, ...args].map(powershellQuote).join(" ");
    return windowsPowerShell(process.env, "shell-bootstrap") + " -NoProfile -NonInteractive -EncodedCommand "
      + Buffer.from(call, "utf16le").toString("base64");
  }
  // Keep legacy PATH resolution if this runtime's name is outside our ownership grammar.
  return `exec ${parseManagedClaudeNodeCommand(pinned) ? pinned : `node ${quotedArgs}`}`;
}
