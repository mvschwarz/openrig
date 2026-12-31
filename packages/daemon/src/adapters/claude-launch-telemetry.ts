import fs from "node:fs";
import type { StatusLineDecision } from "../domain/types.js";
import path from "node:path";
import { projectRootForLocalSettings } from "../domain/claude-credential-precedence.js";
import { isLaunchCollectorCommand, stripOwnedRelayHooks } from "../domain/claude-owned-settings.js";
import { type ActivityRelayEvent, managedClaudeNodeCommand, parseManagedClaudeNodeCommand } from "../domain/claude-activity-hooks.js";
import { durableNodeExecutable } from "../domain/durable-node-executable.js";
import { throttledCollectorCommand } from "../domain/claude-statusline-throttle.js";
import { contextUsageDirectory, providerUsageDirectory } from "../domain/telemetry-state-paths.js";
import { composeClaudeLaunchSettings, readSettingsFile, type ClaudeDeniedMcpSizeChoice, type ClaudeSettingsSeat } from "./claude-settings-transport.js";

export type ClaudeLaunchTelemetry = (input: {
  args: string[];
  nodeId: string;
  cwd: string;
  session: string;
  paneSession: string;
  configDir?: string;
  executable?: string;
  activitySelected?: boolean;
  warnings: string[];
  onStatusLineDecision?: (decision: StatusLineDecision) => void;
  /** The saved deny list this launch puts in its settings, to leave out if they would be too large to start with. */
  denied?: ClaudeDeniedMcpSizeChoice;
  /** #3766: leave the project's shared settings as they are (an in-place restart, whose running Claude may still read them). */
  keepProjectSettings?: boolean;
}) => Promise<string[]>;

type Settings = Record<string, unknown>;
type SettingsLayer = { file: string; name: "user" | "project" | "local"; settings: Settings };
export type ClaudeLocalSettingsCleanup = { file: string; apply: () => void };
function asObject(value: unknown): Settings | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Settings : undefined;
}

function readSettings(file: string): Settings | undefined {
  try {
    // Keep following settings-layer symlinks and check the opened target before reading it.
    const text = readSettingsFile(file, { followSymlinks: true });
    return text.trim() === "" ? {} : asObject(JSON.parse(text));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
  }
}

/** Scope follows Claude's own flags. Managed settings still outrank the launch's value. */
function settingsLayers(args: string[], cwd: string, configDir: string, warnings: string[]): Array<SettingsLayer | undefined> {
  let sources = "user,project,local";
  for (const [index, arg] of args.entries()) {
    if (arg === "--setting-sources") sources = args[index + 1] ?? "";
    else if (arg.startsWith("--setting-sources=")) sources = arg.slice("--setting-sources=".length);
  }
  const enabled = sources.split(",");
  const files: Array<{ file: string; name: SettingsLayer["name"] }> = [
    ...(enabled.includes("user") ? [{ file: path.join(configDir, "settings.json"), name: "user" as const }] : []),
    ...(enabled.includes("project") ? [{ file: path.join(cwd, ".claude", "settings.json"), name: "project" as const }] : []),
  ];
  let localRootUnreadable = false;
  if (enabled.includes("local")) {
    files.push({ file: path.join(cwd, ".claude", "settings.local.json"), name: "local" });
    try {
      const localRoot = projectRootForLocalSettings(cwd);
      if (localRoot && localRoot !== cwd) files.push({ file: path.join(localRoot, ".claude", "settings.local.json"), name: "local" });
    } catch {
      localRootUnreadable = true;
    }
  }
  const layers = files.map(({ file, name }) => {
    const settings = readSettings(file);
    return settings && { file, name, settings };
  });
  if (localRootUnreadable) {
    warnings.push("OpenRig could not read the Claude project root and left the status line to Claude.");
    layers.push(undefined);
  } else if (layers.includes(undefined)) {
    warnings.push("OpenRig could not inspect a Claude settings file and left the status line to Claude.");
  }
  return layers;
}

function hookEntries(settings: Settings | undefined, event: string): Settings[] {
  const groups = asObject(settings?.hooks)?.[event];
  if (!Array.isArray(groups)) return [];
  return groups.flatMap<Settings>((group: unknown) => {
    const values = asObject(group)?.hooks;
    return Array.isArray(values) ? values.map(asObject).filter((hook): hook is Settings => hook !== undefined) : [];
  });
}

function reusableRelayCommand(command: unknown, relay: string, node: string): command is string {
  if (typeof command !== "string") return false;
  const parsed = parseManagedClaudeNodeCommand(command);
  if (!parsed || parsed.args.length !== 1 || parsed.args[0] !== relay) return false;
  // A durable settings layer's PATH lookup resolves in Claude's environment, not the daemon's.
  if (parsed.executable === "node" || parsed.executable === node) return true;
  try {
    fs.accessSync(parsed.executable, fs.constants.X_OK);
    return fs.statSync(parsed.executable).isFile();
  } catch { return false; }
}

type LaunchMaterial = ClaudeSettingsSeat & {
  openrigHome: string;
  cwd: string;
  configDir: string;
  collector: string | undefined;
  relay: string;
  /** Undefined when the selected fallback or its manifest could not be staged. Keep the previous hooks in that case. */
  events: readonly ActivityRelayEvent[] | undefined;
  throttleSeconds: number | null;
  prepareLocalCleanup?: () => ClaudeLocalSettingsCleanup | undefined;
  denied?: ClaudeDeniedMcpSizeChoice;
  onStatusLineDecision?: (decision: StatusLineDecision) => void;
};

function settingsPath(file: string): string {
  // A retained settings layer may reach the cleanup target through a symlink.
  try { return fs.realpathSync.native(file); } catch { return path.resolve(file); }
}

/** A --bare or --safe-mode launch takes no telemetry, and still must not send a list that keeps Claude from starting. */
export function withoutClaudeLaunchTelemetry(args: string[], seat: ClaudeSettingsSeat, cwd: string, warnings: string[],
  denied?: ClaudeDeniedMcpSizeChoice): string[] {
  return denied ? composeClaudeLaunchSettings(args, seat, cwd, warnings, settings => settings, undefined, undefined, denied) : args;
}

/** Put telemetry in Claude's one launch-local settings value before applying any planned project cleanup. */
export function withClaudeLaunchTelemetry(args: string[], material: LaunchMaterial, warnings: string[]): string[] {
  if (args.includes("--bare") || args.includes("--safe-mode")) {
    material.onStatusLineDecision?.({ decision: "unknown", reason: "settings_disabled", collectorAdded: false });
    return withoutClaudeLaunchTelemetry(args, material, material.cwd, warnings, material.denied);
  }
  const layers = settingsLayers(args, material.cwd, material.configDir, warnings);
  const layerSettings = layers.map(layer => layer?.settings);
  const layersReadable = !layerSettings.includes(undefined);
  const node = durableNodeExecutable();
  let customLineKept = false;
  let decision: StatusLineDecision = { decision: "unknown", reason: layersReadable ? "collector_unavailable" : "settings_unreadable", collectorAdded: false };
  let cleanup: ClaudeLocalSettingsCleanup | undefined;
  return composeClaudeLaunchSettings(args, material, material.cwd, warnings, (settings, requirePrivateFile) => {
    const result = { ...settings };
    if (material.events) {
      if (layersReadable) cleanup = material.prepareLocalCleanup?.();
      const cleanupFile = cleanup && settingsPath(cleanup.file);
      const retained = cleanupFile ? layers.filter(layer => layer && settingsPath(layer.file) !== cleanupFile) : layers;
      const hooks = { ...asObject(settings.hooks) };
      const removedRelay = stripOwnedRelayHooks(hooks);
      for (const { event, timeout } of material.events) {
        // Deduplicate only against layers that will keep their relay. A layer losing its owned hook cannot supply
        // the replacement, which must run on the durable interpreter instead of inheriting a legacy keg path.
        const command = retained.flatMap(layer => hookEntries(layer?.settings, event)).map(hook => hook.command)
          .find((entry): entry is string => reusableRelayCommand(entry, material.relay, node))
          ?? managedClaudeNodeCommand(node, material.relay);
        const group = { hooks: [{ type: "command", command, ...(timeout === undefined ? {} : { timeout }) }] };
        const groups = hooks[event];
        hooks[event] = [...(Array.isArray(groups) ? groups : []), group];
      }
      if (material.events.length > 0 || removedRelay) {
        if (Object.keys(hooks).length > 0) result.hooks = hooks;
        else delete result.hooks;
      }
    }

    const contextDir = contextUsageDirectory(material.openrigHome);
    const collectorCommand = material.collector && managedClaudeNodeCommand(node, material.collector,
      contextDir, providerUsageDirectory(material.openrigHome));
    const ownedCollector = (command: string) => isLaunchCollectorCommand(command, material.session, collectorCommand);
    const statusLine = asObject(settings.statusLine);
    const commandedLines = [...layerSettings, settings].reverse().map(layer => asObject(layer?.statusLine))
      .filter((line): line is Settings & { command: string } => typeof line?.command === "string" && line.command.trim() !== "");
    const customLine = commandedLines.find(line => !ownedCollector(line.command));
    if (collectorCommand && !customLine && layersReadable) {
      const command = material.throttleSeconds === null ? collectorCommand : throttledCollectorCommand({
        collectorCommand, contextDir, sessionName: material.session, seconds: material.throttleSeconds,
      });
      const statusFields = layerSettings.reduce<Settings>((fields, layer) => ({ ...fields, ...asObject(layer?.statusLine) }), {});
      result.statusLine = { ...statusFields, ...statusLine, type: "command", command };
      decision = { decision: "collector_added", collectorAdded: true };
    } else {
      if (customLine && customLine !== commandedLines[0] && layersReadable) {
        // A project collector can stay in place for another occupant. Give this launch the renderer it would mask.
        const { type: _type, command: _command, ...launchFields } = statusLine ?? {};
        result.statusLine = { ...customLine, ...launchFields };
        requirePrivateFile();
      } else if (statusLine && typeof statusLine.command === "string" && ownedCollector(statusLine.command)) {
        const { type: _type, command: _command, ...rest } = statusLine;
        if (Object.keys(rest).length) result.statusLine = rest;
        else delete result.statusLine;
      }
      customLineKept = !!customLine && (layersReadable || customLine === statusLine);
      if (customLineKept) {
        const layer = customLine === statusLine ? "--settings" : layers.find(layer => asObject(layer?.settings.statusLine) === customLine)?.name;
        decision = { decision: "kept_custom", ...(layer ? { layer } : {}), collectorAdded: false };
      }
    }
    return result;
  }, () => {
    if (customLineKept) {
      if (material.throttleSeconds !== null) warnings.push("OpenRig kept the configured Claude status line and skipped its context collector throttle.");
      else if (material.collector) warnings.push("OpenRig kept your configured Claude status line and did not add its context collector. If your status line does not already collect OpenRig samples, see the wrapper: https://github.com/mvschwarz/openrig/blob/main/docs/reference/claude-status-line.md#feed-both-commands-the-same-input");
    }
    material.onStatusLineDecision?.(decision);
    cleanup?.apply();
  }, reason => {
    // The private overlay never took effect. Its renderer/collector decision does not describe the fallback arguments.
    material.onStatusLineDecision?.({ decision: "unknown", reason, collectorAdded: false });
  }, material.denied);
}
