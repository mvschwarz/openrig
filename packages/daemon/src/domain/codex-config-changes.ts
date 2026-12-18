// What OpenRig itself wrote to a Codex config this daemon run, held until a person's conversation hears it. OpenRig writes
// there when it starts a Codex seat, the kernel's own at `rig daemon start` included, so the write can land after the
// command a person's agent ran has returned, and nothing that agent reads shows it. The queue's reply to that conversation's
// next handover or close carries it once (routes/queue.ts), and the agent tells the person. Only what was written is said:
// a file's keys compared before OpenRig's first unreported write and after its latest one, and the team plugin step's own
// line for an install, a skip or a wait.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import nodePath from "node:path";
import { parse as parseToml } from "smol-toml";
import { CODEX_CONVERSATION_PLUGIN_KEY } from "./codex-core-plugin-install.js";

type Doc = Record<string, unknown>;
/** A file's text before OpenRig's first unreported write and after its latest one (null: it couldn't be read). */
interface FileChanges { before: string | null; after: string | null; keys: Map<string, string[]> }

export class CodexConfigChanges {
  private files = new Map<string, FileChanges>();
  private notes: Array<{ line: string; key?: string }> = [];

  /** `readNow` reads a config file as it is at that moment (null: it can't be read). */
  constructor(private readonly readNow: (path: string) => string | null = readTextOrNull) {}

  /** One write OpenRig made to a Codex config file (config.toml or hooks.json), with its text before and after (null: it
   *  couldn't be read). `owns` keeps only the keys that write could have made: Codex's own install runs while another Codex
   *  session may write the same file. */
  record(path: string, before: string | null, after: string | null, owns?: (key: string[]) => boolean): void {
    if (before === after) return;
    const a = before === null ? null : readDoc(path, before), b = after === null ? null : readDoc(path, after);
    // A side that can't be read leaves the file reported as changed, never itemized; with `owns`, not claimed at all.
    if ((!a || !b) && owns) return;
    const keys = a && b ? changedKeys(a, b).filter((key) => !owns || owns(key)) : [[]];
    if (keys.length === 0) return;
    const file = this.files.get(path) ?? { before, after, keys: new Map<string, string[]>() };
    file.after = after;
    for (const key of keys) file.keys.set(JSON.stringify(key), key);
    this.files.set(path, file);
  }

  /** The team plugin step's own line for the person (codexCorePluginNotice): an install, trust added, a skip or a wait. A
   *  `key` names a line a later step replaces, or withdraws with clearNote: a wait in one Codex home. */
  note(line: string, key?: string): void {
    if (key) this.clearNote(key);
    if (!this.notes.some((note) => note.line === line)) this.notes.push(key ? { line, key } : { line });
  }

  /** Withdraw a keyed line that's no longer true, such as a wait whose upgrade has since installed. File changes stay. */
  clearNote(key: string): void {
    this.notes = this.notes.filter((note) => note.key !== key);
  }

  hasPending(): boolean {
    return this.files.size > 0 || this.notes.length > 0;
  }

  /** The changed config.toml files that record no choice about the person's optional conversation plugin (no
   *  `[plugins."openrig@openrig-app"]` entry, on or off), called before take() clears them. Each file is read as it is
   *  now, when the reply is made, not as OpenRig left it: the person may have chosen since (a yes with the writes, the
   *  plugin installed after the launch). Only a file with a change still standing counts (describeFile, as take() says
   *  it), and one that can't be read now isn't listed: nothing is claimed about it. */
  conversationPluginUnanswered(): string[] {
    return [...this.files].filter(([path, file]) => {
      if (nodePath.basename(path) !== "config.toml" || describeFile(path, file) === null) return false;
      const text = this.readNow(path);
      const doc = text === null ? null : readDoc(path, text);
      return doc !== null && !(isTable(doc.plugins) && doc.plugins[CODEX_CONVERSATION_PLUGIN_KEY] !== undefined);
    }).map(([path]) => path);
  }

  /** Everything not yet reported, as advice to the agent, or null. Reading it clears it. */
  take(): string | null {
    const changed = [...this.files].map(([path, file]) => describeFile(path, file)).filter((line): line is string => line !== null);
    const lines = [...changed, ...this.notes.map((note) => note.line)];
    this.files.clear();
    this.notes = [];
    if (lines.length === 0) return null;
    // Only a file change still standing is called a change. A plugin step's line alone (a skip or a wait) is reported
    // under a neutral heading.
    return changed.length > 0
      ? "OpenRig changed Codex config while starting its Codex seats. Tell the person in your next message to them, naming each "
        + `change: ${lines.join(" ")}`
      : `While starting its Codex seats, OpenRig reported on its team plugin. Tell the person in your next message to them: ${lines.join(" ")}`;
  }
}

/** The optional conversation plugin's question, carried by the reply that tells the person's conversation about OpenRig's
 *  writes to a Codex config that records no choice about it. The agent relays that reply, so the question comes with
 *  something it already reads and passes on, rather than from a rule it has to remember. It never holds anything up. */
export function conversationPluginOffer(configs: string[]): string {
  return `Then, if you are Codex and this conversation uses that Codex home: ${series(configs)} ${configs.length === 1 ? "has" : "have"} `
    + `no entry for the optional openrig plugin for this conversation (${CODEX_CONVERSATION_PLUGIN_KEY}, not the team's `
    + "openrig-core@openrig), so the person hasn't chosen it or turned it down there. Unless you've already asked them in this "
    + "conversation, they've told you no, or they've said not to ask about the plugin, ask after the changes, as its own question, whether they want it. "
    + "Ask even if you expect a decline: naming it and saying you'll leave it out unless requested isn't asking. "
    + "Keep a no, and don't repeat the offer if they said not to ask again. It brings the team's questions and result "
    + "into this conversation between turns (on a Codex whose codex queue has --resume, such as 0.171.0); without it they wait "
    + "until the person next writes. The rigs skill's writes-and-scope.md (\"When you are Codex\") says what it adds and writes. "
    + "A yes to the team's writes isn't a yes to it: their answer decides, and don't add it without one.";
}

function readTextOrNull(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function readDoc(path: string, text: string): Doc | null {
  try {
    if (!text.trim()) return {};
    return (nodePath.basename(path) === "hooks.json" ? JSON.parse(text) : parseToml(text)) as Doc;
  } catch {
    return null;
  }
}

/** A TOML table or JSON object; a date is a value. */
const isTable = (value: unknown): value is Doc => typeof value === "object" && value !== null && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** Every key whose value differs: a table is walked, an array or a value is one key. */
function changedKeys(a: unknown, b: unknown, key: string[] = []): string[][] {
  if (isTable(a) || isTable(b)) {
    if ((a !== undefined && !isTable(a)) || (b !== undefined && !isTable(b))) return [key];
    const x = (a ?? {}) as Doc, y = (b ?? {}) as Doc;
    return [...new Set([...Object.keys(x), ...Object.keys(y)])].flatMap((name) => changedKeys(x[name], y[name], [...key, name]));
  }
  return isDeepStrictEqual(a, b) ? [] : [key];
}

const at = (doc: Doc, key: string[]): unknown => key.reduce<unknown>((value, name) => (isTable(value) ? value[name] : undefined), doc);
/** A hook's state entry without `enabled`: its trust, so a hook turned off or on isn't read as trust renewed. */
const withoutEnabled = (value: unknown): unknown => (isTable(value) ? Object.fromEntries(Object.entries(value).filter(([field]) => field !== "enabled")) : value);
const enabledOf = (value: unknown): unknown => (isTable(value) ? value.enabled : undefined);
const keyName = (key: string[]) => key.map((name) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name))).join(".");
const valueText = (value: unknown) => (typeof value === "string" ? JSON.stringify(value) : String(value));

/** What one key path did between two versions of a file, for a named thing. */
interface Moves { added: string[]; changed: string[]; removed: string[] }
const moves = (): Moves => ({ added: [], changed: [], removed: [] });
function put(target: Moves, was: unknown, is: unknown, name: string): void {
  const list = was === undefined ? target.added : is === undefined ? target.removed : target.changed;
  if (!list.includes(name)) list.push(name);
}
const series = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * One sentence for a file, in plain words and by kind, so the person can hear each change by name: MCP servers with their
 * endpoints (configured, not a record of any call), workspaces trusted, Codex's hooks feature, OpenRig's activity hooks and
 * their trust, plugin marketplaces and plugins, a plugin's hook trust, then anything else by its key.
 */
function describeFile(path: string, file: FileChanges): string | null {
  const scope = `${path}, which every Codex session using that Codex home reads`;
  const a = file.before === null ? null : readDoc(path, file.before), b = file.after === null ? null : readDoc(path, file.after);
  if (!a || !b || [...file.keys.values()].some((key) => key.length === 0)) return `OpenRig changed ${scope}.`;
  const mcp = moves(), workspaces = moves(), hookEvents = moves(), marketplaces = moves(), plugins = moves();
  const trust = new Map<string, Moves>(); // by the plugin that owns the hook; "" for OpenRig's own activity hooks
  const toggled = new Map<string, { off: string[]; on: string[] }>(); // hooks turned off or back on, by the same owner
  const features: string[] = [], other: string[] = [];
  const add = (items: string[], item: string) => { if (!items.includes(item)) items.push(item); };
  for (const key of file.keys.values()) {
    if (isDeepStrictEqual(at(a, key), at(b, key))) continue; // a later write put it back
    const [top, name] = key as [string, string | undefined];
    const named = name === undefined ? null : [top, name];
    if (named && top === "mcp_servers") { put(mcp, at(a, named), at(b, named), name!); continue; }
    if (named && top === "projects") { put(workspaces, at(a, named), at(b, named), name!); continue; }
    if (named && top === "marketplaces") { put(marketplaces, at(a, named), at(b, named), name!); continue; }
    if (named && top === "plugins") { put(plugins, at(a, named), at(b, named), name!); continue; }
    if (top === "hooks" && name === "state" && key.length > 2) {
      const entry = key.slice(0, 3), owner = /^([^:/]+@[^:/]+):/.exec(key[2]!)?.[1] ?? "";
      const was = at(a, entry), is = at(b, entry);
      // `enabled` turns a hook off or back on; the other fields are its trust. A change in `enabled` alone isn't a trust change.
      if (was === undefined || is === undefined || !isDeepStrictEqual(withoutEnabled(was), withoutEnabled(is))) {
        const owned = trust.get(owner) ?? moves();
        trust.set(owner, owned);
        put(owned, was, is, key[2]!);
      }
      const off = enabledOf(is) === false && enabledOf(was) !== false, on = is !== undefined && enabledOf(was) === false && enabledOf(is) !== false;
      if (off || on) {
        const flipped = toggled.get(owner) ?? { off: [], on: [] };
        toggled.set(owner, flipped);
        add(off ? flipped.off : flipped.on, key[2]!);
      }
      continue;
    }
    if (top === "hooks" && key.length === 2) { put(hookEvents, at(a, key), at(b, key), name!); continue; }
    const is = at(b, key);
    if (top === "features" && name === "hooks" && key.length === 2) {
      add(features, is === true ? "turned Codex hooks on (features.hooks = true)" : is === undefined ? "removed features.hooks"
        : `set features.hooks = ${valueText(is)}`);
      continue;
    }
    // Anything else by its key: a table under a top-level one is named whole when it came or went whole.
    const table = key.length > 2 ? key.slice(0, 2) : null;
    if (table && at(a, table) === undefined && isTable(at(b, table))) { add(other, `added [${keyName(table)}]`); continue; }
    if (table && at(b, table) === undefined && isTable(at(a, table))) { add(other, `removed [${keyName(table)}]`); continue; }
    if (is === undefined) add(other, `removed ${keyName(key)}`);
    else if (Array.isArray(is) || isTable(is)) add(other, `${at(a, key) === undefined ? "added" : "changed"} ${keyName(key)}`);
    else add(other, `set ${keyName(key)} = ${valueText(is)}`);
  }
  const items: string[] = [];
  const server = (name: string) => { const url = at(b, ["mcp_servers", name, "url"]); return typeof url === "string" ? `${name} (${url})` : name; };
  const servers = (names: string[]) => `${names.length === 1 ? "the MCP server" : "the MCP servers"} ${series(names)}`;
  if (mcp.added.length) items.push(`added ${servers(mcp.added.map(server))}, which those sessions can call (configured, not a record of any call)`);
  if (mcp.changed.length) items.push(`changed ${servers(mcp.changed.map(server))}`);
  if (mcp.removed.length) items.push(`removed ${servers(mcp.removed)}`);
  const folders = (names: string[]) => `${names.length === 1 ? "the folder" : "the folders"} ${series(names)}`;
  if (workspaces.added.length) items.push(`trusted ${folders(workspaces.added)} as ${workspaces.added.length === 1 ? "a Codex workspace" : "Codex workspaces"}`);
  if (workspaces.changed.length) items.push(`changed the workspace trust for ${folders(workspaces.changed)}`);
  if (workspaces.removed.length) items.push(`removed the workspace trust for ${folders(workspaces.removed)}`);
  items.push(...features);
  if (hookEvents.added.length) items.push(`added OpenRig's activity hooks for ${series(hookEvents.added)}`);
  if (hookEvents.changed.length) items.push(`changed the hooks for ${series(hookEvents.changed)}`);
  if (hookEvents.removed.length) items.push(`removed OpenRig's activity hooks for ${series(hookEvents.removed)}`);
  const trustLines = (owner: string) => {
    const owned = trust.get(owner), flipped = toggled.get(owner);
    const of = (n: number) => (owner ? `${count(n, "hook", "hooks")} of ${owner}` : count(n, "activity hook", "activity hooks"));
    if (owned?.added.length) items.push(`added trust for ${of(owned.added.length)}`);
    if (owned?.changed.length) items.push(`renewed the trust for ${of(owned.changed.length)}`);
    if (owned?.removed.length) items.push(`removed the trust for ${of(owned.removed.length)}`);
    if (flipped?.off.length) items.push(`turned off ${of(flipped.off.length)}`);
    if (flipped?.on.length) items.push(`turned back on ${of(flipped.on.length)}`);
  };
  trustLines("");
  for (const name of marketplaces.added) items.push(`added the plugin marketplace ${name}`);
  for (const name of marketplaces.changed) items.push(`changed the plugin marketplace ${name}`);
  for (const name of marketplaces.removed) items.push(`removed the plugin marketplace ${name}`);
  for (const name of [...plugins.added, ...plugins.changed]) {
    const was = at(a, ["plugins", name, "enabled"]), is = at(b, ["plugins", name, "enabled"]);
    items.push(is === true && was !== true ? `enabled the plugin ${name}` : is === false && was !== false ? `disabled the plugin ${name}`
      : `${plugins.added.includes(name) ? "added" : "changed"} the plugin entry ${name}`);
  }
  for (const name of plugins.removed) items.push(`removed the plugin entry ${name}`);
  for (const owner of new Set([...trust.keys(), ...toggled.keys()])) if (owner) trustLines(owner);
  items.push(...other);
  return items.length > 0 ? `OpenRig changed ${scope}: ${items.join("; ")}.` : null;
}
