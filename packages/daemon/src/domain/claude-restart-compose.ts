import { parseManagedClaudeNodeCommand } from "./claude-activity-hooks.js";
import { basename } from "node:path";
import { ownClaudeSettings, type ClaudeSettingsSeat } from "../adapters/claude-settings-transport.js";
import { shellWords } from "../adapters/shell-quote.js";
import { withHookBridge } from "../adapters/kernel-authority.js";

/**
 * #3766 — the arguments a Claude seat restarted in place is launched with: the running Claude's own mapped options, in
 * their order, with only OpenRig's own settings entries set or cleared to what OpenRig selects now. Everything else in
 * the running launch (model, effort, permission mode, custom settings and hooks, native MCP and plugin options) is kept
 * as it runs; a saved choice that differs is the caller's to show, never applied here. The caller adds the seat's saved
 * model when the running launch has no --model (resolveContinuationModel). The adapter separately refreshes OpenRig's own
 * selected role MCP maps and a provenance-marked opt-out when it builds the launch.
 *
 * OpenRig's own entries are matched by their command words, never a substring: the hook bridge's waiter and turn hooks.
 * A settings file OpenRig can't read keeps the running settings as they are, and the bridge, when selected, is reported
 * as not applied rather than as kept. OpenRig's status line and activity hooks aren't composed here: the restart's
 * command runs them through the launch's own step, as every launch does (claude-launch-telemetry.ts).
 */

export type OwnedSettingName = "hook_bridge";

/** What OpenRig selects for this seat's launch now, with why when it's off. */
export interface OwnedSettingSelection {
  hookBridge: { on: boolean; why?: string };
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
// The events a launch puts the bridge at (kernel-authority.ts withHookBridge): StopFailure is the turn end Claude Code sends
// instead of Stop when an API error ends the turn (#4275).
const BRIDGE_EVENTS = ["SessionStart", "Stop", "StopFailure", "UserPromptSubmit"] as const;
const isObject = (value: unknown): value is Settings => !!value && typeof value === "object" && !Array.isArray(value);

/** OpenRig's hook bridge hook as withHookBridge writes it: `<node> <…/claude-hook-bridge.cjs> waiter|turn`. */
export function isHookBridgeHook(hook: unknown): boolean {
  if (!isObject(hook) || hook["type"] !== "command" || typeof hook["command"] !== "string") return false;
  const parsed = parseManagedClaudeNodeCommand(hook["command"]);
  const words = parsed ? [parsed.executable, ...parsed.args] : shellWords(hook["command"]);
  return words.length === 3 && /^node(?:js)?(?:\.exe)?$/.test(basename(words[0]!)) && basename(words[1]!) === BRIDGE_SCRIPT
    && (words[2] === "waiter" || words[2] === "turn");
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
  // The keys keep their order, so a value with no bridge in it compares unchanged and keeps its exact argument.
  return Object.fromEntries(Object.entries(settings).flatMap(([key, value]) =>
    key !== "hooks" ? [[key, value]] : Object.keys(hooks).length ? [[key, hooks]] : []));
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

/** Compose the restart's arguments from the running Claude's mapped options (`captured`, identity options already
 *  removed). `bridgeScript` is for tests; production uses the bundled script, as a launch does. */
export function composeClaudeRestartArguments(captured: readonly string[], selection: OwnedSettingSelection,
  seat?: ClaudeSettingsSeat, bridgeScript?: string): ComposedClaudeRestart {
  const found = entries(captured, seat);
  const bridgeOn = selection.hookBridge.on;
  const bridge = bridgeOn ? selectedBridge(bridgeScript) : null;

  if (found.some((entry) => !entry.value)) {
    const opaque = "The running Claude's --settings is a file OpenRig can't read, so its settings are sent as they are; OpenRig can't see or change";
    return {
      args: [...captured],
      settings: [
        { name: "hook_bridge", running: "unknown", selected: bridgeOn ? "on" : "off", composed: "unknown", result: "not_applied",
          detail: `${opaque} its hook bridge hooks there.` },
      ],
    };
  }

  const values = found.map((entry) => entry.value!);
  const last = values.length - 1;
  const runningBridge = values.some((value) => bridgeEntries(value).length > 0);
  // The bridge comes out of every value; what OpenRig selects now goes into the last one, as a launch puts it.
  let next = values.map((value) => withoutBridge(value));
  const add = (change: (value: Settings) => Settings) => {
    if (next.length === 0) next = [change({})];
    else next[next.length - 1] = change(next[next.length - 1]!);
  };
  if (bridge) add((value) => withBridge(value, bridge));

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

  return { args, settings: [bridgeOutcome] };
}
