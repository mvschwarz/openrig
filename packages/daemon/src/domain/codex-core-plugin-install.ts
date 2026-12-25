import nodePath from "node:path";
import { parse as parseToml } from "smol-toml";

// Codex loads the openrig-core plugin's hooks only from a plugin installed through its own marketplace path and enabled
// in its config. OpenRig installs it with Codex's own commands (`codex plugin marketplace add`, `codex plugin add`), which
// write `[plugins."openrig-core@openrig"] enabled = true` into the user config.toml. Before any install or reinstall,
// OpenRig reads the person's choice and never overrides it:
// - an explicit `enabled = false` for the plugin keeps it disabled;
// - with no explicit value for the plugin, an effective `[plugins._default] enabled = false` keeps it disabled too (Codex
//   applies that default to an entry without its own `enabled`, and an install would replace it with an explicit true);
//   like Codex, a higher layer's `_default` overrides a lower one's;
// - an explicit `enabled = true` is the person's choice and allows it;
// - a layer that exists but can't be read or parsed leaves the answer unknown, so nothing is installed.
// The layers read are the config files Codex reads at fixed paths: the system config, the user config, and the legacy
// managed config, in Codex's precedence order. Profiles, project config, session flags, MDM and cloud-managed config are
// not visible here; the report says so.

export const CODEX_CORE_MARKETPLACE = "openrig";
export const CODEX_CORE_PLUGIN = "openrig-core";
export const CODEX_CORE_PLUGIN_KEY = `${CODEX_CORE_PLUGIN}@${CODEX_CORE_MARKETPLACE}`;

// The optional conversation plugin a person adds to their own Codex conversation (the rigs skill's offer). It brings the
// team's questions and results into THAT conversation; a managed seat has its own delivery through openrig-core, and the
// plugin's hooks do nothing in a seat. Loaded there, its hook review stops the seat at startup. So a managed launch
// leaves it out of its own Codex process with a launch override, never a config edit. Codex 0.151.0 and later read
// plugin enablement from the merged config, where `-c` outranks the user config, and the startup hook review lists only
// enabled plugins' hooks; an older Codex accepts the override and ignores it. Codex splits override keys on every dot,
// even inside quotes, so the id (which has none) stays unquoted, and `.enabled` stays: `plugins.<id>=false` would replace
// the plugin's table.
export const CODEX_CONVERSATION_PLUGIN_KEY = "openrig@openrig-app";
export const CODEX_CONVERSATION_PLUGIN_OFF = `plugins.${CODEX_CONVERSATION_PLUGIN_KEY}.enabled=false`;

/** A config file Codex loads for a seat. `managed`: Codex's legacy managed config, which outranks launch flags. `project`: a
 *  folder's `.codex/config.toml`, which Codex loads only in a folder it trusts. */
export type CodexVisibleLayer = CodexConfigLayerRead & { managed?: boolean; project?: boolean };

/** Whether a `plugins` table at any depth (the top level, or a legacy `[profiles.<name>]`) names the conversation plugin. */
function namesConversationPlugin(value: unknown): boolean {
  if (!isTable(value)) return false;
  return Object.entries(value).some(([key, item]) =>
    (key === "plugins" && isTable(item) && item[CODEX_CONVERSATION_PLUGIN_KEY] !== undefined) || namesConversationPlugin(item));
}

const MAY_STOP = `the seat may stop at Codex's "Hooks need review" for that plugin's two hooks. The choice there is yours: `
  + `"Continue without trusting" keeps the seat working, and the team's delivery doesn't use those hooks.`;

/**
 * What a managed launch does about the person's conversation plugin, from the config files Codex loads for the seat
 * (lowest precedence first) and the seat's Codex version. `off`: pass `CODEX_CONVERSATION_PLUGIN_OFF`, only when a file
 * OpenRig read names the plugin, since naming one the person never added could lead Codex to copy it into its cache.
 * `notes`: what the launch can't establish (deliver and report; nothing is refused): an unread file that could enable the
 * plugin where the flag doesn't reach, Codex's managed config enabling it above launch flags, and an unknown or older
 * Codex version. Nothing is said when the plugin is plainly absent, or named and left out on a Codex that honours it.
 */
export function codexConversationPluginPlan(layers: CodexVisibleLayer[], version: { value?: string; error?: string }):
  { off: boolean; notes: string[] } {
  const unread: Array<{ path: string; managed: boolean; reason: string }> = [];
  let named = false;
  let managedOn: string | undefined;
  for (const layer of layers) {
    if (layer.state === "absent") continue;
    if (layer.state === "unreadable") { unread.push({ path: layer.path, managed: !!layer.managed, reason: layer.reason }); continue; }
    let doc: unknown;
    try { doc = parseToml(layer.content); }
    catch (error) { unread.push({ path: layer.path, managed: !!layer.managed, reason: (error as Error).message.split("\n")[0]! }); continue; }
    if (!namesConversationPlugin(doc)) continue;
    named = true;
    const plugins = isTable(doc) ? doc["plugins"] : undefined;
    const entry = isTable(plugins) ? plugins[CODEX_CONVERSATION_PLUGIN_KEY] : undefined;
    if (layer.managed && isTable(entry) && entry["enabled"] === true) managedOn = layer.path;
  }
  const notes: string[] = [];
  // With the flag passed, only a managed file outranks it; without it, any unread file could be the one that enables it.
  const relevant = unread.filter((file) => !named || file.managed);
  if (relevant.length > 0) {
    notes.push(`OpenRig couldn't read ${relevant.map((file) => `${file.path} (${file.reason})`).join(", ")}, so it can't tell whether `
      + `that file enables your conversation plugin ${CODEX_CONVERSATION_PLUGIN_KEY} for this seat. If it does, ${MAY_STOP}`);
  }
  if (!named) return { off: false, notes };
  if (managedOn) {
    notes.push(`Codex's managed config ${managedOn} enables your conversation plugin ${CODEX_CONVERSATION_PLUGIN_KEY}, and it outranks `
      + `launch flags, so this seat still loads it: ${MAY_STOP}`);
  }
  const match = version.value ? /^(\d+)\.(\d+)/.exec(version.value.trim()) : null;
  if (!match) {
    notes.push(`OpenRig couldn't read this seat's Codex version${version.error ? ` (${version.error})` : version.value ? ` ("${version.value.trim()}")` : ""}, `
      + `so it can't tell whether that Codex honours the launch flag that leaves your conversation plugin ${CODEX_CONVERSATION_PLUGIN_KEY} out `
      + `(Codex 0.151.0 or later does). On an older Codex, ${MAY_STOP}`);
  } else if (!codexHonoursPluginOverride(version.value!)) {
    notes.push(`Codex ${version.value!.trim()} can't leave your conversation plugin ${CODEX_CONVERSATION_PLUGIN_KEY} out of this seat `
      + `(that needs Codex 0.151.0 or later), so ${MAY_STOP}`);
  }
  return { off: true, notes };
}

/** Codex 0.151.0 or later, where a `-c plugins.<id>.enabled` override reaches plugin loading. */
export function codexHonoursPluginOverride(version: string): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  return parseInt(match[1]!, 10) > 0 || parseInt(match[2]!, 10) >= 151;
}

/** The config files Codex reads at fixed paths, lowest precedence first, as `{ name, path }`. */
export function codexReadableConfigLayers(codexHome: string, systemDir = "/etc/codex"): Array<{ name: string; path: string }> {
  return [
    { name: "system config", path: nodePath.join(systemDir, "config.toml") },
    { name: "user config", path: nodePath.join(codexHome, "config.toml") },
    { name: "legacy managed config", path: nodePath.join(systemDir, "managed_config.toml") },
  ];
}

/** One layer's text: absent (no file), its contents, or why it couldn't be read. */
export type CodexConfigLayerRead = { name: string; path: string } & ({ state: "absent" } | { state: "read"; content: string } | { state: "unreadable"; reason: string });

export type CodexCorePluginEnablement =
  | { decision: "allow"; reason: string }
  | { decision: "disabled"; reason: string }
  | { decision: "unknown"; reason: string };

const NOT_VISIBLE = "profile, project, session-flag, MDM and cloud-managed config aren't visible to OpenRig";

/** Whether OpenRig may run Codex's install for the plugin, from the layers it can read. */
export function codexCorePluginEnablement(layers: CodexConfigLayerRead[]): CodexCorePluginEnablement {
  let explicit: { enabled: boolean; layer: string } | undefined;
  let defaultOff: string | undefined;
  for (const layer of layers) {
    if (layer.state === "absent") continue;
    if (layer.state === "unreadable") return { decision: "unknown", reason: `${layer.name} at ${layer.path} can't be read (${layer.reason})` };
    let doc: Record<string, unknown>;
    try { doc = parseToml(layer.content) as Record<string, unknown>; }
    catch (error) { return { decision: "unknown", reason: `${layer.name} at ${layer.path} can't be parsed (${(error as Error).message.split("\n")[0]})` }; }
    const plugins = doc["plugins"];
    if (plugins === undefined) continue;
    if (!isTable(plugins)) return { decision: "unknown", reason: `${layer.name} has a plugins value that isn't a table` };
    const entry = plugins[CODEX_CORE_PLUGIN_KEY];
    if (entry !== undefined) {
      if (!isTable(entry)) return { decision: "unknown", reason: `${layer.name} has a ${CODEX_CORE_PLUGIN_KEY} value that isn't a table` };
      if (entry["enabled"] !== undefined) {
        if (typeof entry["enabled"] !== "boolean") return { decision: "unknown", reason: `${layer.name} sets ${CODEX_CORE_PLUGIN_KEY}.enabled to a non-boolean` };
        explicit = { enabled: entry["enabled"], layer: layer.name };
      }
    }
    const fallback = plugins["_default"];
    if (fallback !== undefined) {
      if (!isTable(fallback) || (fallback["enabled"] !== undefined && typeof fallback["enabled"] !== "boolean")) {
        return { decision: "unknown", reason: `${layer.name} has a plugins._default that this reader doesn't recognise` };
      }
      // Layers come lowest precedence first, as Codex merges them: a higher layer's _default replaces a lower one's.
      if (fallback["enabled"] === false) defaultOff = layer.name;
      else if (fallback["enabled"] === true) defaultOff = undefined;
    }
  }
  if (explicit) {
    return explicit.enabled
      ? { decision: "allow", reason: `${CODEX_CORE_PLUGIN_KEY} is explicitly enabled in the ${explicit.layer}` }
      : { decision: "disabled", reason: `${CODEX_CORE_PLUGIN_KEY} is explicitly disabled in the ${explicit.layer}; it stays disabled` };
  }
  if (defaultOff) return { decision: "disabled", reason: `plugins._default disables plugins in the ${defaultOff}; ${CODEX_CORE_PLUGIN_KEY} stays disabled` };
  return { decision: "allow", reason: `no layer OpenRig can read disables ${CODEX_CORE_PLUGIN_KEY} (${NOT_VISIBLE})` };
}

/** The `[marketplaces.openrig]` source recorded in the user config, if any. */
export function recordedMarketplaceSource(userConfig: string | null): string | null | undefined {
  if (userConfig === null) return undefined;
  let doc: Record<string, unknown>;
  try { doc = parseToml(userConfig) as Record<string, unknown>; } catch { return null; }
  const marketplaces = doc["marketplaces"];
  if (!isTable(marketplaces)) return undefined;
  const entry = marketplaces[CODEX_CORE_MARKETPLACE];
  if (entry === undefined) return undefined;
  return isTable(entry) && typeof entry["source"] === "string" ? entry["source"] : null;
}

/** Whether the user config sets an explicit `enabled = true` for the plugin (what Codex's install writes there). */
export function userLayerEnablesCorePlugin(userConfig: string | null): boolean {
  if (userConfig === null) return false;
  let doc: Record<string, unknown>;
  try { doc = parseToml(userConfig) as Record<string, unknown>; } catch { return false; }
  const plugins = doc["plugins"];
  const entry = isTable(plugins) ? plugins[CODEX_CORE_PLUGIN_KEY] : undefined;
  return isTable(entry) && entry["enabled"] === true;
}

/** The local marketplace manifest that lists the vendored plugin, in a layout Codex reads (`.agents/plugins/marketplace.json`). */
export function codexCoreMarketplaceManifest(): string {
  return `${JSON.stringify({
    name: CODEX_CORE_MARKETPLACE,
    interface: { displayName: "OpenRig" },
    plugins: [{ name: CODEX_CORE_PLUGIN, source: `./${CODEX_CORE_PLUGIN}` }],
  }, null, 2)}\n`;
}

export const CODEX_MARKETPLACE_MANIFEST_PATH = nodePath.join(".agents", "plugins", "marketplace.json");

function isTable(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
