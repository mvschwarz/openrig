// What OpenRig itself wrote to a Codex config this daemon run, held until a person's conversation hears it. OpenRig writes
// there when it starts a Codex seat, the kernel's own at `rig daemon start` included, so the write can land after the
// command a person's agent ran has returned, and nothing that agent reads shows it. The queue's reply to that conversation's
// next handover or close carries it once (routes/queue.ts), and the agent tells the person. Only what was written is said:
// a file's keys compared before OpenRig's first unreported write and after its latest one, and the team plugin step's own
// line for an install, a skip or a wait.
import { isDeepStrictEqual } from "node:util";
import nodePath from "node:path";
import { parse as parseToml } from "smol-toml";

type Doc = Record<string, unknown>;
/** A file's text before OpenRig's first unreported write and after its latest one (null: it couldn't be read). */
interface FileChanges { before: string | null; after: string | null; keys: Map<string, string[]> }

export class CodexConfigChanges {
  private files = new Map<string, FileChanges>();
  private notes: string[] = [];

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

  /** The team plugin step's own line for the person (codexCorePluginNotice): an install, trust added, a skip or a wait. */
  note(line: string): void {
    if (!this.notes.includes(line)) this.notes.push(line);
  }

  hasPending(): boolean {
    return this.files.size > 0 || this.notes.length > 0;
  }

  /** Everything not yet reported, as advice to the agent, or null. Reading it clears it. */
  take(): string | null {
    const lines = [...this.files].map(([path, file]) => describeFile(path, file)).filter((line): line is string => line !== null);
    lines.push(...this.notes);
    this.files.clear();
    this.notes = [];
    if (lines.length === 0) return null;
    return `OpenRig changed Codex config while starting its Codex seats. Tell the person in your next message to them: ${lines.join(" ")}`;
  }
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
const keyName = (key: string[]) => key.map((name) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name))).join(".");
const valueText = (value: unknown) => (typeof value === "string" ? JSON.stringify(value) : String(value));

/** One sentence for a file: tables that came or went whole, values set or removed, and hook trust entries counted. */
function describeFile(path: string, file: FileChanges): string | null {
  const scope = `${path}, which every Codex session using that Codex home reads`;
  const a = file.before === null ? null : readDoc(path, file.before), b = file.after === null ? null : readDoc(path, file.after);
  if (!a || !b || [...file.keys.values()].some((key) => key.length === 0)) return `OpenRig changed ${scope}.`;
  const items: string[] = [];
  const add = (item: string) => { if (!items.includes(item)) items.push(item); };
  const trust = { added: new Set<string>(), changed: new Set<string>(), removed: new Set<string>() };
  for (const key of file.keys.values()) {
    if (isDeepStrictEqual(at(a, key), at(b, key))) continue; // a later write put it back
    if (key[0] === "hooks" && key[1] === "state" && key.length > 2) {
      const entry = key.slice(0, 3), was = at(a, entry), is = at(b, entry);
      (was === undefined ? trust.added : is === undefined ? trust.removed : trust.changed).add(entry[2]!);
      continue;
    }
    // A table under a top-level one ([mcp_servers.exa], [plugins."openrig-core@openrig"]) is named whole when it came or went whole.
    const table = key.length > 2 ? key.slice(0, 2) : null;
    if (table && at(a, table) === undefined && isTable(at(b, table))) { add(`added [${keyName(table)}]`); continue; }
    if (table && at(b, table) === undefined && isTable(at(a, table))) { add(`removed [${keyName(table)}]`); continue; }
    const was = at(a, key), is = at(b, key);
    if (is === undefined) add(`removed ${keyName(key)}`);
    else if (Array.isArray(is) || isTable(is)) add(`${was === undefined ? "added" : "changed"} ${keyName(key)}`);
    else add(`set ${keyName(key)} = ${valueText(is)}`);
  }
  for (const [verb, entries] of [["added", trust.added], ["changed", trust.changed], ["removed", trust.removed]] as const) {
    if (entries.size > 0) items.push(`${verb} ${entries.size} hook trust ${entries.size === 1 ? "entry" : "entries"} under [hooks.state]`);
  }
  return items.length > 0 ? `OpenRig changed ${scope}: ${items.join("; ")}.` : null;
}
