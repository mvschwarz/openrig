// #5208: Codex PreToolUse and PostToolUse hooks a seat declares, as a `codex_tool_hooks` runtime resource. This module reads
// a declaration, keeps OpenRig's record of which declared hooks it wrote for which seats, and decides what a launch changes.
// It never grants trust: Codex reviews a declared hook itself, and until a person trusts it there Codex skips it.

import path from "node:path";
import { isDeepStrictEqual } from "node:util";

export const CODEX_TOOL_HOOKS_RESOURCE = "codex_tool_hooks";
export const CODEX_TOOL_HOOK_EVENTS = ["PreToolUse", "PostToolUse"] as const;
/** The events of OpenRig's own activity hooks, which it writes into the same Codex home. */
export const OPENRIG_ACTIVITY_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "PermissionRequest"] as const;
export type CodexToolHookEvent = (typeof CODEX_TOOL_HOOK_EVENTS)[number];
/** The event's name in Codex's hook keys (`<config.toml>:<label>:<group>:<handler>`). */
export const CODEX_TOOL_HOOK_LABEL: Record<CodexToolHookEvent, string> = { PreToolUse: "pre_tool_use", PostToolUse: "post_tool_use" };

export interface CodexToolHookHandler { type: "command"; command: string; timeout?: number; statusMessage?: string; onFailure?: "continue" | "block" }
/** One handler per group: Codex trusts, turns off and positions each handler on its own, so each declared one is its own hook. */
export interface CodexToolHookGroup { matcher?: string; hooks: [CodexToolHookHandler] }
export interface CodexToolHook { event: CodexToolHookEvent; group: CodexToolHookGroup }
/** One hook OpenRig wrote, and the seats whose declaration it is. Seats that share a Codex home share an equal hook. The rest
 *  is only in the record kept while config.toml changes, and says what that change does to the hook:
 *  - `change`: config.toml gets a hook that wasn't recorded ("new") or one that was ("again"), or loses it ("out");
 *  - `left`: the seat that stops declaring it;
 *  - `off`: it takes over the "off" of a hook remembered in `off`. */
interface WrittenToolHook extends CodexToolHook { seats: string[]; change?: (typeof CHANGES)[number]; left?: string; off?: true }
const CHANGES = ["new", "again", "out"] as const;
/** `off`: hooks a person had turned off when their last declaration went away, so declaring one again keeps it off.
 *  `unwritten`: hooks a launch that stopped was writing, and that config.toml didn't have at the next launch, with the seats that
 *  still declare them. If another seat writes one, those seats count for it too. */
export interface CodexToolHookRecord { schema: 1; hooks: WrittenToolHook[]; off: CodexToolHook[]; unwritten?: WrittenToolHook[] }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function onlyKeys(value: Record<string, unknown>, allowed: string[], where: string): void {
  // Codex ignores a field it doesn't know, so a misspelt onFailure would leave a guard open without a word.
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new Error(`${where}: unknown field ${unknown.map((key) => JSON.stringify(key)).join(", ")} (allowed: ${allowed.join(", ")})`);
}

/** A declared matcher group, as one group per handler. */
function readGroups(value: unknown, where: string): CodexToolHookGroup[] {
  if (!isRecord(value)) throw new Error(`${where}: must be an object`);
  onlyKeys(value, ["matcher", "hooks"], where);
  const { matcher, hooks } = value;
  if (matcher !== undefined && typeof matcher !== "string") throw new Error(`${where}.matcher: must be a string`);
  if (!Array.isArray(hooks) || hooks.length === 0) throw new Error(`${where}.hooks: must be a non-empty list`);
  return hooks.map((handler: unknown, index) => {
    const at = `${where}.hooks[${index}]`;
    if (!isRecord(handler)) throw new Error(`${at}: must be an object`);
    onlyKeys(handler, ["type", "command", "timeout", "statusMessage", "onFailure"], at);
    const { type, command, timeout, statusMessage, onFailure } = handler;
    if (type !== "command") throw new Error(`${at}.type: must be "command"`);
    if (typeof command !== "string" || !command.trim()) throw new Error(`${at}.command: must be a non-empty string`);
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || (timeout as number) < 1)) throw new Error(`${at}.timeout: must be a whole number of seconds, 1 or more`);
    if (statusMessage !== undefined && typeof statusMessage !== "string") throw new Error(`${at}.statusMessage: must be a string`);
    if (onFailure !== undefined && onFailure !== "continue" && onFailure !== "block") throw new Error(`${at}.onFailure: must be "continue" or "block"`);
    return { ...(matcher !== undefined ? { matcher } : {}), hooks: [{ type, command, ...(timeout !== undefined ? { timeout: timeout as number } : {}),
      ...(statusMessage !== undefined ? { statusMessage } : {}), ...(onFailure !== undefined ? { onFailure } : {}) }] };
  });
}

/** A group OpenRig wrote or recorded: exactly one handler. */
function readGroup(value: unknown): CodexToolHookGroup {
  const groups = readGroups(value, "group");
  if (groups.length !== 1) throw new Error("not a single-handler group");
  return groups[0]!;
}

function readHook(value: unknown): CodexToolHook {
  if (!isRecord(value) || !(CODEX_TOOL_HOOK_EVENTS as readonly unknown[]).includes(value.event)) throw new Error("unsupported hook event");
  return { event: value.event as CodexToolHookEvent, group: readGroup(value.group) };
}

function readWrittenHook(hook: unknown): WrittenToolHook {
  const { seats, change, left, off } = isRecord(hook) ? hook : {};
  if (!Array.isArray(seats) || !seats.every((seat) => typeof seat === "string") || ![undefined, ...CHANGES].includes(change as never)
    || (left !== undefined && typeof left !== "string") || (off !== undefined && off !== true)) throw new Error("unsupported tool-hook record");
  return { ...readHook(hook), seats: seats as string[], ...({ change, left, off } as Pick<WrittenToolHook, "change" | "left" | "off">) };
}

/** A declaration file: `{ "hooks": { "PreToolUse": [<group>], "PostToolUse": [<group>] } }`, in the shape Codex's own
 *  hooks.json has. Anything Codex would ignore or refuse is refused here, and so is a trust record (`hooks.state`). */
export function parseCodexToolHooks(content: string): CodexToolHook[] {
  const document: unknown = JSON.parse(content);
  if (!isRecord(document)) throw new Error("must be a JSON object");
  onlyKeys(document, ["hooks"], "the file");
  if (!isRecord(document.hooks)) throw new Error("hooks: must be an object");
  onlyKeys(document.hooks, [...CODEX_TOOL_HOOK_EVENTS], "hooks");
  const declared: CodexToolHook[] = [];
  for (const event of CODEX_TOOL_HOOK_EVENTS) {
    const groups = document.hooks[event];
    if (groups === undefined) continue;
    if (!Array.isArray(groups)) throw new Error(`hooks.${event}: must be a list`);
    groups.forEach((value, index) => declared.push(...readGroups(value, `hooks.${event}[${index}]`).map((group) => ({ event, group }))));
  }
  return declared;
}

export const codexToolHookRecordPath = (configPath: string): string => path.join(path.dirname(configPath), ".openrig-tool-hooks.json");

/** OpenRig's record beside a config.toml; throws on one it can't read as its own, so nothing is changed from a guess. */
export function parseCodexToolHookRecord(saved: string | undefined): CodexToolHookRecord {
  if (saved === undefined) return { schema: 1, hooks: [], off: [] };
  const value: unknown = JSON.parse(saved);
  if (!isRecord(value) || value.schema !== 1 || !Array.isArray(value.hooks) || !Array.isArray(value.off)
    || (value.unwritten !== undefined && !Array.isArray(value.unwritten))) throw new Error("unsupported tool-hook record");
  return { schema: 1, hooks: value.hooks.map(readWrittenHook), off: value.off.map(readHook), ...(value.unwritten ? { unwritten: value.unwritten.map(readWrittenHook) } : {}) };
}

/** Whether a group read from config.toml or a record is this one. TOML tables are parsed without Object's prototype. */
export function sameToolHookGroup(a: unknown, b: CodexToolHookGroup): boolean {
  try { return isDeepStrictEqual(readGroup(a), b); } catch { return false; }
}

const sameHook = (a: CodexToolHook, b: CodexToolHook) => a.event === b.event && isDeepStrictEqual(a.group, b.group);
/** The same command on the same matcher: one hook, whatever else about it changed. */
const sameTarget = (a: CodexToolHook, b: CodexToolHook) => a.event === b.event && a.group.matcher === b.group.matcher
  && a.group.hooks[0].command === b.group.hooks[0].command;

/** The record as config.toml now has it. A launch that stopped, or whose write failed, can leave the one it kept while
 *  config.toml changed. That change counts as made only when all of it is in the file. Otherwise the seat that was leaving a
 *  hook still has it, and a new hook that isn't there is `unwritten`: never written, or deleted by the person since. One that
 *  is there counts as OpenRig's, even if the person wrote it since. The file can't tell the two apart in either case. A record
 *  that says nothing of a change is taken as it is. */
function settledRecord(record: CodexToolHookRecord, inFile: (hook: CodexToolHook) => boolean): CodexToolHookRecord {
  if (!record.unwritten && !record.hooks.some((hook) => hook.change || hook.left !== undefined || hook.off)) return record;
  const changes = record.hooks.filter((hook) => hook.change), made = changes.length > 0 && changes.every((hook) => inFile(hook) === (hook.change !== "out"));
  const settle = (all: WrittenToolHook[]) => all.map(({ event, group, seats, left }) => ({ event, group, seats: made || left === undefined ? seats : [...seats, left] })).filter((hook) => hook.seats.length > 0);
  const missing = [...record.hooks.filter((hook) => hook.change === "new"), ...record.unwritten ?? []].filter((hook) => !inFile(hook));
  const hooks = settle([...record.hooks, ...record.unwritten ?? []].filter((hook) => !missing.includes(hook))), unwritten = settle(missing);
  // A recorded hook that is in the file has its own choice there. One that isn't still needs the "off" it is remembered with.
  const off = [...record.off, ...record.hooks.filter((hook) => hook.off)].filter((hook) => !inFile(hook) || !hooks.some((kept) => sameHook(kept, hook)));
  return { schema: 1, hooks, off: off.map(({ event, group }) => ({ event, group })), ...(unwritten.length > 0 ? { unwritten } : {}) };
}

/** One event's groups after the change, each with the position it had (null: new), and whether a written one starts turned off. */
export interface ToolHookEventPlan { event: CodexToolHookEvent; groups: Array<{ from: number | null; group: unknown; off?: boolean }> }

/**
 * What one seat's declaration changes in a Codex home other seats, and the person, also use:
 * - a hook this seat no longer declares leaves once no other seat declares it;
 * - an edited one (the same command, or the event's only change) keeps its place. Its trust doesn't carry over: Codex asks
 *   again. While another seat still declares the old version, the new one is added beside it;
 * - a person's "off" stays with a hook that keeps its command and matcher. When an "off" one leaves or changes either, any
 *   other new hook of the event may be what it became, so they all start off;
 * - a new one goes after every existing group, because Codex keys trust and "off" by position;
 * - a group equal to one the person wrote is theirs: it isn't written twice, and is never removed.
 * With `partial` (a declaration couldn't be read), nothing of this seat's is replaced or removed.
 * `during` is the record to keep while config.toml changes: the new one, and what the change does to each hook.
 */
export function planCodexToolHooks(input: {
  groupsOf: (event: CodexToolHookEvent) => unknown[];
  turnedOff: (event: CodexToolHookEvent, group: number) => boolean;
  record: CodexToolHookRecord; seat: string; declared: CodexToolHook[]; partial?: boolean;
}): { events: ToolHookEventPlan[]; record: CodexToolHookRecord; during: CodexToolHookRecord } {
  const { seat } = input;
  const isIn = (groups: unknown[], hook: CodexToolHook) => groups.some((candidate) => sameToolHookGroup(candidate, hook.group));
  const settled = settledRecord(input.record, (hook) => isIn(input.groupsOf(hook.event), hook));
  let hooks = settled.hooks.map((hook) => ({ ...hook, seats: [...hook.seats] }));
  let off = [...settled.off];
  // This launch says anew what its seat declares. Another seat's still stands until its own next launch.
  const waiting = (settled.unwritten ?? []).map((hook) => ({ ...hook, seats: input.partial ? hook.seats : hook.seats.filter((name) => name !== seat) }));
  const events: ToolHookEventPlan[] = [];
  for (const event of CODEX_TOOL_HOOK_EVENTS) {
    const existing = input.groupsOf(event);
    const at = (group: CodexToolHookGroup) => existing.findIndex((candidate) => sameToolHookGroup(candidate, group));
    const wanted = input.declared.filter((hook, index, all) => hook.event === event && all.findIndex((other) => sameHook(hook, other)) === index);
    const mine = hooks.filter((hook) => hook.event === event && hook.seats.includes(seat));
    const gone = mine.filter((hook) => !wanted.some((want) => sameHook(want, hook)));
    const stale = input.partial ? [] : gone;
    // Hooks to write: not in the file, and not another seat's already.
    const fresh = wanted.filter((want) => at(want.group) < 0 && !hooks.some((hook) => sameHook(want, hook)));
    const surelyIs = new Map<WrittenToolHook, CodexToolHook>();
    for (const old of gone) {
      const next = fresh.filter((want) => sameTarget(want, old));
      if (next.length === 1 && gone.filter((other) => sameTarget(other, old)).length === 1) surelyIs.set(old, next[0]!);
    }
    const startsOff = new Set(wanted.filter((want) => off.some((hook) => sameTarget(hook, want))));
    for (const old of gone) {
      const index = at(old.group);
      if (index < 0 || !input.turnedOff(event, index)) continue;
      const next = surelyIs.get(old), sure = [...surelyIs.values()];
      for (const want of next ? [next] : fresh.filter((other) => !sure.includes(other))) startsOff.add(want);
    }
    // Which old hook's place each new one takes.
    const editOf = new Map(surelyIs);
    const unplaced = () => fresh.filter((want) => ![...editOf.values()].includes(want));
    const unreplaced = () => stale.filter((old) => !editOf.has(old));
    for (const old of unreplaced()) {
      const next = unplaced().find((want) => want.group.hooks[0].command === old.group.hooks[0].command);
      if (next) editOf.set(old, next);
    }
    if (unreplaced().length === 1 && unplaced().length === 1) editOf.set(unreplaced()[0]!, unplaced()[0]!);
    /** Marks a hook about to be written, and forgets the "off" it was remembered with. */
    const write = (want: CodexToolHook) => {
      off = off.filter((hook) => !sameTarget(hook, want));
      return { group: want.group, ...(startsOff.has(want) ? { off: true } : {}) };
    };

    const groups: ToolHookEventPlan["groups"] = existing.map((group, from) => ({ from, group }));
    const removed = new Set<number>();
    const placed = new Set<CodexToolHook>();
    for (const old of stale) {
      const index = at(old.group), edit = editOf.get(old), wasOff = index >= 0 && input.turnedOff(event, index);
      old.seats = old.seats.filter((name) => name !== seat);
      if (old.seats.length === 0) hooks = hooks.filter((hook) => hook !== old);
      if (old.seats.length === 0 && wasOff && !off.some((hook) => sameHook(hook, old))) off.push({ event, group: old.group });
      if (old.seats.length === 0 && index >= 0 && edit) {
        groups[index] = { from: index, ...write(edit) };
        placed.add(edit);
        continue;
      }
      if (old.seats.length > 0 || index < 0) continue;
      removed.add(index);
    }
    for (const want of wanted) {
      const written = hooks.find((hook) => sameHook(hook, want));
      if (written) { if (!written.seats.includes(seat)) written.seats.push(seat); }
      else if (fresh.includes(want)) hooks.push({ ...want, seats: [...new Set([seat, ...waiting.find((hook) => sameHook(hook, want))?.seats ?? []])] });
    }
    const next = groups.filter((_, index) => !removed.has(index));
    // A recorded hook gone from the file (a person's edit, a restored backup) is still declared, so it is written again too.
    for (const want of wanted) {
      if (at(want.group) >= 0 || placed.has(want)) continue;
      next.push({ from: null, ...write(want) });
    }
    if (next.length !== existing.length || next.some((entry, index) => entry.from !== index || entry.group !== existing[index])) events.push({ event, groups: next });
  }
  const during = [...settled.hooks, ...hooks.filter((hook) => !settled.hooks.some((old) => sameHook(old, hook)))].map(({ event, group }): WrittenToolHook => {
    const hook = { event, group }, old = settled.hooks.find((other) => sameHook(other, hook)), kept = hooks.find((other) => sameHook(other, hook));
    const after = events.find((plan) => plan.event === event)?.groups, was = isIn(input.groupsOf(event), hook);
    const will = after ? isIn(after.map((entry) => entry.group), hook) : was;
    return { ...hook, seats: kept?.seats ?? [], ...(was === will ? {} : { change: was ? "out" : old ? "again" : "new" }),
      ...(old?.seats.includes(seat) && !kept?.seats.includes(seat) ? { left: seat } : {}),
      ...(after?.some((entry) => entry.off && sameToolHookGroup(entry.group, group)) && settled.off.some((other) => sameTarget(other, hook)) ? { off: true } : {}) };
  });
  const unwritten = waiting.filter((hook) => !hooks.some((other) => sameHook(other, hook)));
  const still = unwritten.filter((hook) => hook.seats.length > 0);
  return {
    events, record: { schema: 1, hooks, off, ...(still.length > 0 ? { unwritten: still } : {}) },
    during: { schema: 1, hooks: during, off, ...(unwritten.length > 0 ? { unwritten: unwritten.map((hook) =>
      settled.unwritten!.some((old) => sameHook(old, hook) && old.seats.length > hook.seats.length) ? { ...hook, left: seat } : hook) } : {}) },
  };
}

/** Parsed inline `hooks` without the groups OpenRig wrote for a seat's declaration. */
export function withoutDeclaredToolHooks(hooks: unknown, record: CodexToolHookRecord): unknown {
  if (!isRecord(hooks) || record.hooks.length === 0) return hooks;
  return Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [event, !Array.isArray(groups) ? groups
    : groups.filter((group) => !record.hooks.some((hook) => hook.event === event && sameToolHookGroup(group, hook.group)))]));
}
