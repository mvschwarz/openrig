import fs from "node:fs";
import type { StatusLineDecision } from "../domain/types.js";
import path from "node:path";
import { isLaunchCollectorCommand, stripOwnedRelayHooks } from "../domain/claude-owned-settings.js";
import { type ActivityRelayEvent, managedClaudeNodeCommand, parseManagedClaudeNodeCommand } from "../domain/claude-activity-hooks.js";
import { durableNodeExecutable } from "../domain/durable-node-executable.js";
import { throttledCollectorCommand } from "../domain/claude-statusline-throttle.js";
import { contextUsageDirectory, providerUsageDirectory } from "../domain/telemetry-state-paths.js";
import { composeClaudeLaunchSettings, claudeSettingsLayers, withClaudeSeatFolder, type ClaudeDeniedMcpSizeChoice, type ClaudeSeatFolder, type ClaudeSettingsSeat } from "./claude-settings-transport.js";

export type ClaudeLaunchTelemetry = (input: {
  args: string[];
  nodeId: string;
  cwd: string;
  session: string;
  paneSession: string;
  /** Prepared current own notes folder, composed on starts, restores and in-place restarts. */
  seatFolder?: ClaudeSeatFolder;
  onSeatFolderAdded?: (folder: string | null) => void;
  configDir?: string;
  executable?: string;
  activitySelected?: boolean;
  warnings: string[];
  onStatusLineDecision?: (decision: StatusLineDecision) => void;
  /** The saved deny list this launch puts in its settings, to leave out if they would be too large to start with. */
  denied?: ClaudeDeniedMcpSizeChoice;
  /** #3766: leave the project's shared settings as they are (an in-place restart, whose running Claude may still read them). */
  keepProjectSettings?: boolean;
  /** #3245: false when this launch runs with launch.claude_sideload off, so it loads no openrig-core whatever the session's
   *  CLAUDE_CODE_PLUGIN_DIRS still names (an in-place restart reads it before the respawn removes it). */
  claudeSideload?: boolean;
}) => Promise<string[]>;

type Settings = Record<string, unknown>;
export type ClaudeLocalSettingsCleanup = { file: string; apply: () => void };
function asObject(value: unknown): Settings | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Settings : undefined;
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
  seatFolder?: ClaudeSeatFolder;
  onSeatFolderAdded?: (folder: string | null) => void;
  relay: string;
  /** Undefined when the selected fallback or its manifest could not be staged. Keep the previous hooks in that case. */
  events: readonly ActivityRelayEvent[] | undefined;
  throttleSeconds: number | null;
  denyInsteadOfPrompting?: boolean;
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
  denied?: ClaudeDeniedMcpSizeChoice, onSeatFolderAdded?: (folder: string | null) => void): string[] {
  return withClaudeSeatFolder(args, undefined, seat, cwd, warnings, { denied, onSeatFolderAdded });
}

/** Put telemetry in Claude's one launch-local settings value before applying any planned project cleanup. */
export function withClaudeLaunchTelemetry(args: string[], material: LaunchMaterial, warnings: string[]): string[] {
  if (args.includes("--bare") || args.includes("--safe-mode")) {
    material.onStatusLineDecision?.({ decision: "unknown", reason: "settings_disabled", collectorAdded: false });
    return withoutClaudeLaunchTelemetry(args, material, material.cwd, warnings, material.denied, material.onSeatFolderAdded);
  }
  const layers = claudeSettingsLayers(args, material.cwd, material.configDir, warnings);
  const layerSettings = layers.map(layer => layer?.settings);
  const layersReadable = !layerSettings.includes(undefined);
  const node = durableNodeExecutable();
  let customLineKept = false;
  let decision: StatusLineDecision = { decision: "unknown", reason: layersReadable ? "collector_unavailable" : "settings_unreadable", collectorAdded: false };
  let cleanup: ClaudeLocalSettingsCleanup | undefined;
  return composeClaudeLaunchSettings(args, material, material.cwd, warnings, (settings, requirePrivateFile) => {
    const result = { ...settings };
    if (material.denyInsteadOfPrompting !== undefined) {
      const permissions = asObject(settings.permissions);
      if (settings.permissions !== undefined && !permissions) {
        warnings.push("OpenRig kept the invalid permissions value in --settings; the saved denyInsteadOfPrompting choice was not applied.");
      } else {
        result.permissions = { ...permissions, denyInsteadOfPrompting: permissions?.denyInsteadOfPrompting === true || material.denyInsteadOfPrompting };
        // Re-read the authored source on every launch so a captured OpenRig overlay never becomes a user choice.
        requirePrivateFile();
      }
    }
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
  }, material.denied, { folder: material.seatFolder, layers: layerSettings, onSeatFolderAdded: material.onSeatFolderAdded });
}
