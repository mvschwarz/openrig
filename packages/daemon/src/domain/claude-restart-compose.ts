import { basename } from "node:path";
import { ownClaudeSettings, type ClaudeSettingsSeat } from "../adapters/claude-settings-transport.js";
import { shellWords } from "../adapters/shell-quote.js";
import { withHookBridge } from "../adapters/kernel-authority.js";
import { isOwnedCollectorCommand } from "./claude-owned-settings.js";

/**
 * #3766 — the arguments a Claude seat restarted in place is launched with: the running Claude's own mapped options, in
 * their order, with only OpenRig's own settings entries set or cleared to what OpenRig selects now. Everything else in
 * the running launch (model, effort, permission mode, custom settings and hooks, MCP and plugin options) is kept as it
 * runs; a saved choice that differs is the caller's to show, never applied here.
 *
 * OpenRig's own entries are matched by their command words, never a substring: the hook bridge's waiter and turn hooks,
 * and the throttled status line. A settings file OpenRig can't read keeps the running settings as they are, and each
 * selected setting is reported as not applied rather than as kept.
 */

export type OwnedSettingName = "hook_bridge" | "status_line";

/** What OpenRig selects for this seat's launch now, with why when it's off. */
export interface OwnedSettingSelection {
  hookBridge: { on: boolean; why?: string };
  /** The throttled status line this launch would set, or null when the seat has none. */
  statusLine: { value: Record<string, unknown> | null; why?: string };
}

/** kept: the restart sends it as the running Claude has it. set / cleared: the restart changes it. not_applied: OpenRig
 *  selects something it can't carry into this launch, and `composed` says what the launch sends instead: the running value
 *  stays, except the hook bridge's own hooks when this daemon has no bridge script, which are dropped (they would call a
 *  script it doesn't ship). */
export type OwnedSettingResult = "kept" | "set" | "cleared" | "not_applied";

export interface OwnedSettingOutcome {
  name: OwnedSettingName;
  running: "on" | "off" | "unknown";
  selected: "on" | "off";
  composed: "on" | "off" | "unknown";
  result: OwnedSettingResult;
  detail: string;
}

export interface ComposedClaudeRestart { args: string[]; settings: OwnedSettingOutcome[] }

type Settings = Record<string, unknown>;
type Entry = { at: number; inline: boolean; value?: Settings };

const BRIDGE_SCRIPT = "claude-hook-bridge.cjs";
const BRIDGE_EVENTS = ["SessionStart", "Stop", "UserPromptSubmit"] as const;
const THROTTLE_PIPE = `; printf '%s' "$p" | `;
const isObject = (value: unknown): value is Settings => !!value && typeof value === "object" && !Array.isArray(value);

/** OpenRig's hook bridge hook as withHookBridge writes it: `<node> <…/claude-hook-bridge.cjs> waiter|turn`. */
export function isHookBridgeHook(hook: unknown): boolean {
  if (!isObject(hook) || hook["type"] !== "command" || typeof hook["command"] !== "string") return false;
  const words = shellWords(hook["command"]);
  return words.length === 3 && /^node(?:js)?(?:\.exe)?$/.test(basename(words[0]!)) && basename(words[1]!) === BRIDGE_SCRIPT
    && (words[2] === "waiter" || words[2] === "turn");
}

/** OpenRig's throttled status line command (claude-statusline-throttle.ts): its throttle prologue, then OpenRig's own
 *  collector. A status line command that is only the collector is the folder's settings.local.json form, not this one. */
export function isThrottledStatusLineCommand(command: unknown): boolean {
  if (typeof command !== "string" || !command.startsWith("f=")) return false;
  const at = command.lastIndexOf(THROTTLE_PIPE);
  return at > 0 && isOwnedCollectorCommand(command.slice(at + THROTTLE_PIPE.length));
}

function entries(args: readonly string[], seat?: ClaudeSettingsSeat): Entry[] {
  const found: Entry[] = [];
  args.forEach((arg, at) => {
    const inline = arg.startsWith("--settings=");
    if (arg !== "--settings" && !inline) return;
    const raw = inline ? arg.slice("--settings=".length) : args[at + 1] ?? "";
    let value: Settings | undefined;
    try { const parsed: unknown = JSON.parse(ownClaudeSettings(raw, seat) ?? raw); if (isObject(parsed)) value = parsed; } catch { /* a foreign file */ }
    found.push({ at, inline, ...(value ? { value } : {}) });
  });
  return found;
}

const hooksOf = (settings: Settings): Settings => isObject(settings["hooks"]) ? settings["hooks"] : {};

/** The settings without OpenRig's bridge hooks: an entry keeps its other hooks, and one left empty is dropped. */
function withoutBridge(settings: Settings): Settings {
  if (!isObject(settings["hooks"])) return settings;
  const hooks: Settings = {};
  for (const [event, list] of Object.entries(settings["hooks"])) {
    if (!Array.isArray(list)) { hooks[event] = list; continue; }
    const kept = list.flatMap((entry) => {
      if (!isObject(entry) || !Array.isArray(entry["hooks"])) return [entry];
      const own = entry["hooks"].filter((hook) => !isHookBridgeHook(hook));
      if (own.length === entry["hooks"].length) return [entry];
      return own.length ? [{ ...entry, hooks: own }] : [];
    });
    if (kept.length) hooks[event] = kept;
  }
  const { hooks: _dropped, ...rest } = settings;
  return Object.keys(hooks).length ? { ...rest, hooks } : rest;
}

function bridgeEntries(settings: Settings): unknown[] {
  return Object.values(hooksOf(settings)).flatMap((list) => Array.isArray(list) ? list : [])
    .flatMap((entry) => isObject(entry) && Array.isArray(entry["hooks"]) ? entry["hooks"].filter(isHookBridgeHook) : []);
}

/** The hooks this daemon's bridge adds, by event, or null when its script isn't installed. */
function selectedBridge(script?: string): Record<string, unknown[]> | null {
  const built = withHookBridge([], true, ...(script ? [script] : []));
  if (built.length !== 2) return null;
  const hooks = hooksOf(JSON.parse(built[1]!) as Settings);
  return Object.fromEntries(BRIDGE_EVENTS.map((event) => [event, Array.isArray(hooks[event]) ? hooks[event] : []]));
}

function withBridge(settings: Settings, bridge: Record<string, unknown[]>): Settings {
  const hooks = { ...hooksOf(settings) };
  for (const [event, list] of Object.entries(bridge)) hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), ...list];
  return { ...settings, hooks };
}

const statusLineOf = (settings: Settings): Settings | undefined => isObject(settings["statusLine"]) ? settings["statusLine"] : undefined;

/** Compose the restart's arguments from the running Claude's mapped options (`captured`, identity options already
 *  removed). `bridgeScript` is for tests; production uses the bundled script, as a launch does. */
export function composeClaudeRestartArguments(captured: readonly string[], selection: OwnedSettingSelection,
  seat?: ClaudeSettingsSeat, bridgeScript?: string): ComposedClaudeRestart {
  const found = entries(captured, seat);
  const bridgeOn = selection.hookBridge.on;
  const statusOn = selection.statusLine.value !== null;
  const bridge = bridgeOn ? selectedBridge(bridgeScript) : null;

  if (found.some((entry) => !entry.value)) {
    const opaque = "The running Claude's --settings is a file OpenRig can't read, so its settings are sent as they are; OpenRig can't see or change";
    return {
      args: [...captured],
      settings: [
        { name: "hook_bridge", running: "unknown", selected: bridgeOn ? "on" : "off", composed: "unknown", result: "not_applied",
          detail: `${opaque} its hook bridge hooks there.` },
        { name: "status_line", running: "unknown", selected: statusOn ? "on" : "off", composed: "unknown", result: "not_applied",
          detail: `${opaque} a status line there.` },
      ],
    };
  }

  const values = found.map((entry) => entry.value!);
  const last = values.length - 1;
  const runningBridge = values.some((value) => bridgeEntries(value).length > 0);
  const running = values.map((value) => statusLineOf(value)).filter((line): line is Settings => !!line);
  // OpenRig's own status line: its throttled collector, or the plain collector an earlier launch sent (any install's path).
  const openrigStatus = (command: unknown) => isThrottledStatusLineCommand(command) || (typeof command === "string" && isOwnedCollectorCommand(command));
  const ownStatus = running.length > 0 && running.every((line) => openrigStatus(line["command"]));
  const customStatus = running.some((line) => !openrigStatus(line["command"]));

  // OpenRig's own entries come out of every value; what OpenRig selects now goes into the last one, as a launch puts it.
  let next = values.map((value) => withoutBridge(value));
  if (!customStatus) next = next.map(({ statusLine: _own, ...rest }) => rest);
  const add = (change: (value: Settings) => Settings) => {
    if (next.length === 0) next = [change({})];
    else next[next.length - 1] = change(next[next.length - 1]!);
  };
  if (bridge) add((value) => withBridge(value, bridge));
  if (statusOn && !customStatus) add((value) => ({ ...value, statusLine: selection.statusLine.value }));

  const args = [...captured];
  if (last < 0) {
    if (next.length && Object.keys(next[0]!).length) args.push("--settings", JSON.stringify(next[0]));
  } else {
    found.forEach((entry, index) => {
      const json = JSON.stringify(next[index]);
      if (json === JSON.stringify(values[index])) return; // an unchanged value keeps its exact argument, file or inline
      if (entry.inline) args[entry.at] = `--settings=${json}`; else args[entry.at + 1] = json;
    });
  }

  const composedBridge = bridge !== null;
  const sameBridge = JSON.stringify(values.flatMap(bridgeEntries)) === JSON.stringify(next.flatMap(bridgeEntries));
  const bridgeOutcome: OwnedSettingOutcome = {
    name: "hook_bridge", running: runningBridge ? "on" : "off", selected: bridgeOn ? "on" : "off",
    composed: composedBridge ? "on" : "off",
    result: bridgeOn && !bridge ? "not_applied"
      : composedBridge === runningBridge ? (sameBridge ? "kept" : "set") : composedBridge ? "set" : "cleared",
    detail: bridgeOn && !bridge
      ? "The hook bridge is selected, but its script isn't installed with this daemon; the restart sends no bridge hooks and delivery stays typed."
      : composedBridge
        ? (runningBridge ? (sameBridge ? "The hook bridge's hooks are sent as they run." : "The hook bridge's hooks are replaced with this daemon's.") : "The hook bridge's hooks are added.")
        : runningBridge ? `The hook bridge's hooks are removed${selection.hookBridge.why ? `: ${selection.hookBridge.why}` : "."}` : "No hook bridge, before or after.",
  };

  const composedStatus = customStatus ? "on" : statusOn ? "on" : "off";
  const runningStatus = running.length > 0 ? "on" : "off";
  const sameStatus = JSON.stringify(running) === JSON.stringify(next.map(statusLineOf).filter(Boolean));
  const statusOutcome: OwnedSettingOutcome = {
    name: "status_line", running: runningStatus, selected: statusOn ? "on" : "off", composed: composedStatus,
    result: customStatus
      ? (statusOn || ownStatus ? "not_applied" : "kept")
      : statusOn ? (ownStatus && sameStatus ? "kept" : "set") : ownStatus ? "cleared" : "kept",
    detail: customStatus
      ? (statusOn
        ? "The running Claude's --settings sets its own status line, which is kept; OpenRig's throttled status line isn't applied."
        : "The running Claude's --settings sets its own status line, which is kept.")
      : statusOn
        ? (ownStatus ? (sameStatus ? "OpenRig's throttled status line is sent as it runs." : "OpenRig's throttled status line is replaced with the one selected now.") : "OpenRig's throttled status line is added.")
        : ownStatus ? `OpenRig's throttled status line is removed${selection.statusLine.why ? `: ${selection.statusLine.why}` : "."}` : "No throttled status line, before or after.",
  };
  return { args, settings: [bridgeOutcome, statusOutcome] };
}
