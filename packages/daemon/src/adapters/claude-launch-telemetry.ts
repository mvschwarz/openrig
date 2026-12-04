import fs from "node:fs";
import path from "node:path";
import { projectRootForLocalSettings } from "../domain/claude-credential-precedence.js";
import { isLaunchCollectorCommand, stripOwnedRelayHooks } from "../domain/claude-owned-settings.js";
import { type ActivityRelayEvent, managedClaudeNodeCommand, parseManagedClaudeNodeCommand } from "../domain/claude-activity-hooks.js";
import { throttledCollectorCommand } from "../domain/claude-statusline-throttle.js";
import { contextUsageDirectory, providerUsageDirectory } from "../domain/telemetry-state-paths.js";
import { composeClaudeLaunchSettings, readSettingsFile, type ClaudeSettingsSeat } from "./claude-settings-transport.js";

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
  /** #3766: leave the project's shared settings as they are (an in-place restart, whose running Claude may still read them). */
  keepProjectSettings?: boolean;
}) => Promise<string[]>;

type Settings = Record<string, unknown>;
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
function settingsLayers(args: string[], cwd: string, configDir: string, warnings: string[]): Array<Settings | undefined> {
  let sources = "user,project,local";
  for (const [index, arg] of args.entries()) {
    if (arg === "--setting-sources") sources = args[index + 1] ?? "";
    else if (arg.startsWith("--setting-sources=")) sources = arg.slice("--setting-sources=".length);
  }
  const enabled = sources.split(",");
  const files = [
    ...(enabled.includes("user") ? [path.join(configDir, "settings.json")] : []),
    ...(enabled.includes("project") ? [path.join(cwd, ".claude", "settings.json")] : []),
  ];
  let localRootUnreadable = false;
  if (enabled.includes("local")) {
    files.push(path.join(cwd, ".claude", "settings.local.json"));
    try {
      const localRoot = projectRootForLocalSettings(cwd);
      if (localRoot && localRoot !== cwd) files.push(path.join(localRoot, ".claude", "settings.local.json"));
    } catch {
      localRootUnreadable = true;
    }
  }
  const layers = files.map(readSettings);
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

function reusableRelayCommand(command: unknown, relay: string): command is string {
  if (typeof command !== "string") return false;
  const parsed = parseManagedClaudeNodeCommand(command);
  if (!parsed || parsed.args.length !== 1 || parsed.args[0] !== relay) return false;
  // A durable settings layer's PATH lookup resolves in Claude's environment, not the daemon's.
  if (parsed.executable === "node" || parsed.executable === process.execPath) return true;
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
  onComposed?: () => void;
};

/** Put OpenRig's telemetry in Claude's one launch-local settings value. Existing projects are read-only. */
export function withClaudeLaunchTelemetry(args: string[], material: LaunchMaterial, warnings: string[]): string[] {
  if (args.includes("--bare") || args.includes("--safe-mode")) return args;
  const layers = settingsLayers(args, material.cwd, material.configDir, warnings);
  const layersReadable = !layers.includes(undefined);
  let customLineKept = false;
  return composeClaudeLaunchSettings(args, material, material.cwd, warnings, (settings, requirePrivateFile) => {
    const result = { ...settings };
    if (material.events) {
      const hooks = { ...asObject(settings.hooks) };
      const removedRelay = stripOwnedRelayHooks(hooks);
      for (const { event, timeout } of material.events) {
        // An existing settings layer may still load alongside this command. Reuse its working spelling for Claude's
        // deduplication, but never carry a removed installation's interpreter forward from captured launch settings.
        const command = layers.flatMap(layer => hookEntries(layer, event)).map(hook => hook.command)
          .find((entry): entry is string => reusableRelayCommand(entry, material.relay))
          ?? managedClaudeNodeCommand(process.execPath, material.relay);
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
    const collectorCommand = material.collector && managedClaudeNodeCommand(process.execPath, material.collector,
      contextDir, providerUsageDirectory(material.openrigHome));
    const ownedCollector = (command: string) => isLaunchCollectorCommand(command, material.session, collectorCommand);
    const statusLine = asObject(settings.statusLine);
    const commandedLines = [...layers, settings].reverse().map(layer => asObject(layer?.statusLine))
      .filter((line): line is Settings & { command: string } => typeof line?.command === "string" && line.command.trim() !== "");
    const customLine = commandedLines.find(line => !ownedCollector(line.command));
    if (collectorCommand && !customLine && layersReadable) {
      const command = material.throttleSeconds === null ? collectorCommand : throttledCollectorCommand({
        collectorCommand, contextDir, sessionName: material.session, seconds: material.throttleSeconds,
      });
      const statusFields = layers.reduce<Settings>((fields, layer) => ({ ...fields, ...asObject(layer?.statusLine) }), {});
      result.statusLine = { ...statusFields, ...statusLine, type: "command", command };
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
    }
    return result;
  }, () => {
    if (customLineKept) {
      if (material.throttleSeconds !== null) warnings.push("OpenRig kept the configured Claude status line and skipped its context collector throttle.");
      else if (material.collector) warnings.push("OpenRig kept your configured Claude status line and did not add its context collector. If your status line does not already collect OpenRig samples, see the wrapper: https://github.com/mvschwarz/openrig/blob/main/docs/reference/claude-status-line.md#feed-both-commands-the-same-input");
    }
    if (layersReadable && material.events) material.onComposed?.();
  });
}
