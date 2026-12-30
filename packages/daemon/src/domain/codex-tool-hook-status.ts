// #5208: where a seat's declared Codex tool hooks stand. Three separate questions, each answered only from what shows it:
// is the hook in config.toml, does Codex report it trusted and turned on, and has the seat's running Codex loaded it. A
// config entry alone answers only the first. What can't be established reads "unknown".

import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import type Database from "better-sqlite3";
import { CODEX_TOOL_HOOKS_RESOURCE, CODEX_TOOL_HOOK_LABEL, OPENRIG_ACTIVITY_HOOK_EVENTS, parseCodexToolHooks, sameToolHookGroup, type CodexToolHook, type CodexToolHookEvent } from "./codex-tool-hooks.js";
import type { AgentActivity } from "./types.js";

export type KnownOrNot = "yes" | "no" | "unknown";

export interface CodexToolHookStatus {
  /** The `codex_tool_hooks` resource that declares it. */
  resource: string;
  /** Absent when the declaration itself couldn't be read. */
  event?: CodexToolHookEvent;
  matcher?: string;
  command?: string;
  /** PreToolUse runs before the call and can stop it; PostToolUse runs after it and can't prevent it. */
  timing?: "before_call_can_stop_it" | "after_call_cannot_prevent_it";
  /** In the seat home's config.toml, as declared, now. */
  written: KnownOrNot;
  /** Codex's own answer for a session started now. OpenRig never grants it. */
  trusted: KnownOrNot;
  /** Codex's own answer: not turned off by a person. */
  enabled: KnownOrNot;
  /** Whether the seat's running Codex has loaded it. Not that it has run, or that its command works. */
  inEffect: KnownOrNot;
  detail: string;
}

/** What the seat's running Codex itself shows: its start (whole epoch seconds), its own home, its arguments, and when one of
 *  OpenRig's activity hooks last ran in it (epoch ms). */
export interface RunningCodexEvidence { startedAt: number; home: string; argv: readonly string[]; hookRanAt?: number }

/** When one of OpenRig's own Codex hooks last ran for a seat, from its latest activity. A state read from the pane isn't one. */
export function codexHookRanAt(activity: Pick<AgentActivity, "runtime" | "evidenceSource" | "rawEvent" | "eventAt"> | null | undefined): number | undefined {
  if (activity?.runtime !== "codex" || activity.evidenceSource !== "runtime_hook" || !(OPENRIG_ACTIVITY_HOOK_EVENTS as readonly unknown[]).includes(activity.rawEvent)) return undefined;
  const at = Date.parse(activity.eventAt ?? "");
  return Number.isFinite(at) ? at : undefined;
}

export interface CodexToolHookStatusInput {
  db: Database.Database;
  nodeId: string;
  cwd: string | null;
  /** The Codex home of the seat's next launch, or null when it isn't known. */
  home: string | null;
  /** "unknown": a seat attached from outside, whose process OpenRig can't see. */
  running: boolean | "unknown";
  /** Why Codex may read other settings than this home's config.toml in `cwd` (a config profile, a launch wrapper). */
  otherSettings?: string;
  /** Codex's `hooks/list` for a session started now in `cwd` with `home`. */
  listHooks?: (cwd: string, home: string) => Promise<{ ok: true; list: unknown } | { ok: false; reason: string }>;
  observeCodex?: () => Promise<RunningCodexEvidence | undefined>;
}

interface Declaration { resource: string; hook?: CodexToolHook; problem?: string }

/** The declaration files of the seat's last launch. */
function declarationFiles(db: Database.Database, nodeId: string): Array<{ resource: string; file: string }> {
  const row = db.prepare("SELECT projection_entries_json FROM node_startup_context WHERE node_id = ? AND runtime = 'codex'")
    .get(nodeId) as { projection_entries_json: string } | undefined;
  if (!row) return [];
  let entries: unknown;
  try { entries = JSON.parse(row.projection_entries_json); } catch { return []; }
  if (!Array.isArray(entries)) return [];
  return (entries as Array<Record<string, unknown> | null>).flatMap((entry) =>
    entry?.resourceType === CODEX_TOOL_HOOKS_RESOURCE && typeof entry.absolutePath === "string" ? [{ resource: String(entry.effectiveId), file: entry.absolutePath }] : []);
}

export const declaresCodexToolHooks = (db: Database.Database, nodeId: string): boolean => declarationFiles(db, nodeId).length > 0;

/** What those files declare now. */
function declaredCodexToolHooks(db: Database.Database, nodeId: string): Declaration[] {
  return declarationFiles(db, nodeId).flatMap(({ resource, file }): Declaration[] => {
    try { return parseCodexToolHooks(fs.readFileSync(file, "utf8")).map((hook) => ({ resource, hook })); }
    catch (error) { return [{ resource, problem: `its declaration ${file} can't be used: ${(error as Error).message}` }]; }
  });
}

type Listed = { enabled: boolean; trustStatus: string };

const realPath = (file: string) => { try { return fs.realpathSync.native(file); } catch { return file; } };

/** Codex's row for the group at `index`, or why there isn't one. */
function listedHook(list: unknown, configPath: string, hook: CodexToolHook, index: number): Listed | string {
  const entry = (list as { data?: Array<{ hooks?: unknown; errors?: Array<{ message?: unknown } | null> }> } | null)?.data?.[0];
  if (!entry || !Array.isArray(entry.hooks)) return "Codex's hooks/list answer has an unrecognized shape";
  const failed = Array.isArray(entry.errors) ? entry.errors[0]?.message : undefined;
  if (typeof failed === "string") return `Codex can't read its configuration: ${failed.split("\n")[0]}`;
  const suffix = `:${CODEX_TOOL_HOOK_LABEL[hook.event]}:${index}:0`;
  const found = (entry.hooks as Array<Record<string, unknown> | null>).filter((row) => typeof row?.key === "string" && row.key.endsWith(suffix)
    && realPath(row.key.slice(0, -suffix.length)) === realPath(configPath) && row.command === hook.group.hooks[0].command);
  const row = found[0];
  if (found.length !== 1 || typeof row?.enabled !== "boolean" || typeof row.trustStatus !== "string") {
    return "Codex doesn't list it among the hooks a session started now would find (hooks turned off in Codex, a managed requirement, or a matcher it can't read)";
  }
  return { enabled: row.enabled, trustStatus: row.trustStatus };
}

/** When a file's content or its place last changed: a copy or a rename can keep an old mtime, but not an old ctime. */
function changedAtMs(file: string): number {
  const target = fs.statSync(file), link = fs.lstatSync(file);
  return Math.max(target.mtimeMs, target.ctimeMs, link.mtimeMs, link.ctimeMs);
}

/** Why the running Codex may not have loaded what this home's config.toml says now; undefined when it's what it started with. */
function notWhatItLoaded(codex: RunningCodexEvidence | undefined, configPath: string, changedAt: number | undefined): string | undefined {
  if (!codex) return "its process can't be read";
  if (realPath(codex.home) !== realPath(path.dirname(configPath))) return `it runs with another Codex home, ${codex.home}`;
  const args = codex.argv.slice(1).join("\n");
  if (/^(?:-p|--profile|--(?:en|dis)able|--dangerously-bypass-hook-trust)(?:=|$)|^-p.|^(?:-c|--config)[\s=]*["']?(?:hooks|features|profile)\b/m.test(args)) return "it was started with options that can change its hooks";
  if (changedAt === undefined || changedAt >= codex.startedAt * 1000) return `${configPath} changed after it started`;
  // Trust and "off" live in this home, but a project's config or a managed requirement can turn every hook off. OpenRig's
  // activity hooks come from the same home, so one that ran in this process shows that nothing did when it started.
  if (codex.hookRanAt === undefined || codex.hookRanAt < (codex.startedAt + 1) * 1000) return "none of OpenRig's own hooks has run in it yet, so its hooks may be off";
  return undefined;
}

/** One row per declared hook; undefined for a seat that declares none, which is read no further. */
export async function readCodexToolHookStatus(input: CodexToolHookStatusInput): Promise<CodexToolHookStatus[] | undefined> {
  const declared = declaredCodexToolHooks(input.db, input.nodeId);
  if (declared.length === 0) return undefined;
  const configPath = input.home ? path.join(input.home, "config.toml") : null;

  let hooks: Record<string, unknown> | null = null;
  let changedAt: number | undefined;
  let unread = "the seat's Codex home isn't known";
  if (configPath) {
    try {
      changedAt = changedAtMs(configPath);
      hooks = (parseToml(fs.readFileSync(configPath, "utf8")) as { hooks?: Record<string, unknown> }).hooks ?? {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") hooks = {};
      else unread = `${configPath} can't be read: ${(error as Error).message.split("\n")[0]}`;
    }
  }
  const indexesOf = (hook: CodexToolHook): number[] => {
    const groups = hooks?.[hook.event];
    return Array.isArray(groups) ? groups.flatMap((group, index) => sameToolHookGroup(group, hook.group) ? [index] : []) : [];
  };

  const anyWritten = declared.some(({ hook }) => hook && indexesOf(hook).length > 0);
  const [listed, codex] = !anyWritten ? [undefined, undefined] : await Promise.all([
    input.otherSettings ? { ok: false as const, reason: input.otherSettings }
      : !input.cwd || !input.home || !input.listHooks ? { ok: false as const, reason: "Codex can't be asked for this seat" }
      : input.listHooks(input.cwd, input.home).catch((error: Error) => ({ ok: false as const, reason: error.message })),
    input.running === true ? input.observeCodex?.().catch(() => undefined) : undefined,
  ]);
  // Dated again after Codex answered: what was read here, its answer and the running process must be about the same file.
  let sameFile = true;
  try { sameFile = !configPath || changedAt === undefined || changedAtMs(configPath) === changedAt; } catch { sameFile = false; }
  if (!sameFile) { hooks = null; unread = `${configPath} changed while it was being read; ask again`; }

  return declared.map(({ resource, hook, problem }): CodexToolHookStatus => {
    if (!hook) return { resource, written: "unknown", trusted: "unknown", enabled: "unknown", inEffect: "unknown", detail: problem ?? "its declaration can't be read" };
    const base = { resource, event: hook.event, ...(hook.group.matcher !== undefined ? { matcher: hook.group.matcher } : {}), command: hook.group.hooks[0].command,
      timing: hook.event === "PreToolUse" ? "before_call_can_stop_it" as const : "after_call_cannot_prevent_it" as const };
    const effect = (value: KnownOrNot, detail: string) => input.running === true ? { inEffect: value, detail }
      : input.running === false ? { inEffect: "no" as const, detail: `${detail}; the seat isn't running` }
      : { inEffect: "unknown" as const, detail: `${detail}; OpenRig can't see this seat's process` };
    if (!hooks) return { ...base, written: "unknown", trusted: "unknown", enabled: "unknown", ...effect("unknown", unread) };
    const indexes = indexesOf(hook);
    if (indexes.length === 0) {
      return { ...base, written: "no", trusted: "unknown", enabled: "unknown",
        ...effect("unknown", `${configPath} doesn't hold it as declared; the seat's next new launch writes it, or warns why not`) };
    }
    const rows = indexes.map((index) => listed?.ok ? listedHook(listed.list, configPath!, hook, index) : listed?.reason ?? "Codex wasn't asked");
    const row = rows[0]!;
    if (typeof row === "string") return { ...base, written: "yes", trusted: "unknown", enabled: "unknown", ...effect("unknown", row) };
    if (rows.some((other) => typeof other === "string" || other.enabled !== row.enabled || other.trustStatus !== row.trustStatus)) {
      return { ...base, written: "yes", trusted: "unknown", enabled: "unknown", ...effect("unknown", `${configPath} holds it more than once, and Codex answers differently for each`) };
    }
    const enabled = row.enabled ? "yes" as const : "no" as const;
    if (!["trusted", "managed", "untrusted", "modified"].includes(row.trustStatus)) {
      return { ...base, written: "yes", trusted: "unknown", enabled, ...effect("unknown", `Codex reports a trust status OpenRig doesn't know (${row.trustStatus})`) };
    }
    const trusted = row.trustStatus === "trusted" || row.trustStatus === "managed";
    const now = !trusted ? `Codex skips it until a person trusts it in Codex (/hooks)${row.trustStatus === "modified" ? "; it changed since it was trusted" : ""}`
      : !row.enabled ? "it is turned off in Codex" : "Codex reports it trusted and on";
    const doubt = notWhatItLoaded(codex, configPath!, changedAt);
    return { ...base, written: "yes", trusted: trusted ? "yes" : "no", enabled,
      ...(doubt ? effect("unknown", `${now}; whether the seat's running Codex loaded that isn't known: ${doubt}`)
        : effect(trusted && row.enabled ? "yes" : "no", `${now}, and ${configPath} hasn't changed since the seat's Codex started`)) };
  });
}
