import { parseManagedClaudeNodeCommand } from "./claude-activity-hooks.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename } from "node:path";
import { readNativeProcessLaunch } from "./native-process-arguments.js";
import type { ClaudeAutoMode } from "./claude-auto-mode.js";
import { lastClaudeSettingsEntry, ownClaudeSettings, type ClaudeSettingsSeat } from "../adapters/claude-settings-transport.js";
import { shellWords } from "../adapters/shell-quote.js";
import { SEAT_SKILL_PLUGIN_NAME } from "./seat-skill-storage.js";

/** Transient argv/config selector only; no general environment values or positional startup input. */
export interface ClaudeContinuationLaunch { args?: string[]; configDir?: string | null; warnings: string[];
  /** What the running launch had that isn't carried: each unmapped option by name (never its value), and "positional
   *  startup input" for a prompt. */
  dropped?: string[] }
const exec = promisify(execFile);
const identity = new Set(["--resume", "-r", "--session-id", "--continue", "-c", "--fork-session", "--from-pr"]);

/** Parse arity from this executable's own help, rather than guessing future flags or replaying a positional prompt. */
export function continuationArguments(argv: string[], help: string): { args: string[]; warnings: string[]; dropped: string[] } {
  const options = new Map<string, { value: boolean; required: boolean; many: boolean }>();
  for (const line of help.split("\n")) {
    const syntax = /^  (-\S.*?)(?: {2,}|$)/.exec(line)?.[1];
    if (!syntax) continue;
    for (const [, flag] of syntax.matchAll(/(?:^|,\s+)(--?[A-Za-z][\w-]*)/g)) options.set(flag!, { value: /[<[]/.test(syntax), required: syntax.includes("<"), many: syntax.includes("...") });
  }
  const args: string[] = [], warnings: string[] = [], dropped: string[] = [];
  const start = /^node(?:\.exe)?$/.test(basename(argv[0] ?? "")) ? 2 : 1;
  for (let n = start; n < argv.length; n++) {
    const arg = argv[n]!, flag = arg.split("=", 1)[0]!;
    const option = options.get(flag);
    if (!option) {
      warnings.push(arg.startsWith("-") ? `Running option ${flag} could not be mapped; not carried.` : "A positional startup input was not replayed.");
      dropped.push(arg.startsWith("-") ? flag : "positional startup input");
      continue;
    }
    const values: string[] = [];
    if (!arg.includes("=") && option.value) {
      while (n + 1 < argv.length && (!argv[n + 1]!.startsWith("-") || (option.required && values.length === 0))) { values.push(argv[++n]!); if (!option.many) break; }
    }
    if (!identity.has(flag)) args.push(arg, ...values);
  }
  return { args, warnings: [...new Set(warnings)], dropped: [...new Set(dropped)] };
}

export async function captureClaudeContinuation(pid: number, executable: string, comparePane?: (env: Readonly<Record<string, string>>) => Promise<string[] | null>, script?: string): Promise<ClaudeContinuationLaunch> {
  const warnings: string[] = [];
  const launch = await readNativeProcessLaunch(pid);
  if (!launch) return { warnings: ["The running Claude argv/environment could not be read; using the seat's ordinary launch settings."] };
  // Values are used only for this transient comparison; only the config selector leaves this function.
  let different: string[] | null = null;
  try { different = await comparePane?.(launch.env) ?? null; } catch { /* name the unknown comparison, never its values */ }
  warnings.push(different === null ? "Running environment could not be compared with the pane's tmux session; only CLAUDE_CONFIG_DIR is captured. Other values use ordinary pane forwarding."
    : different.length ? `Running values differing from the pane's tmux session are not copied: ${different.join(", ")}. Ordinary pane forwarding and current credential/identity channels apply.`
      : "Only CLAUDE_CONFIG_DIR is captured; other values use ordinary pane forwarding and current credential/identity channels.");
  const configDir = launch.env.CLAUDE_CONFIG_DIR ?? null;
  try {
    const { stdout } = await exec(executable, [...(script ? [script] : []), "--help"], { windowsHide: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}), ...(configDir === null ? {} : { CLAUDE_CONFIG_DIR: configDir }) }, encoding: "utf8", timeout: 2000, maxBuffer: 1024 * 1024 });
    if (!stdout.includes("--settings") || !stdout.includes("--resume")) throw new Error("unmapped help");
    const mapped = continuationArguments(launch.argv, stdout);
    if (mapped.args.some(a => a === "--settings" || a.startsWith("--settings="))) warnings.push("Custom --settings is retained; its credential precedence is not verified by this switch. Check Claude /status for the active billing source.");
    return { ...mapped, configDir, warnings: [...warnings, "Kept mapped running Claude options (including settings/model); the startup prompt is not replayed.", ...mapped.warnings] };
  } catch { return { configDir, warnings: [...warnings, "The running Claude options could not be mapped from its help; using the seat's ordinary arguments."] }; }
}

/** #3245: options that load a plugin, which Claude Code refuses under managed `disableSideloadFlags`. */
const SIDELOADED_PLUGIN_OPTIONS = ["--plugin-dir", "--plugin-url"];

/** #3245: a captured launch for a relaunch with `launch.claude_sideload` off, without what loads through a plugin it
 *  doesn't pass, as a fresh launch leaves it off (seatLaunchAdditionsForLaunch): plugin folders and URLs, and the seat's
 *  own agent (`--agent openrig:<name>`, registered only by the seat's generated plugin). Each is named. */
export function withoutSideloadedOptions<T extends ClaudeContinuationLaunch>(launch: T): T {
  if (!launch.args) return launch;
  const args: string[] = [], left: string[] = [];
  for (let n = 0; n < launch.args.length; n++) {
    const arg = launch.args[n]!, flag = arg.split("=", 1)[0]!, inline = arg !== flag;
    const value = inline ? arg.slice(flag.length + 1) : launch.args[n + 1];
    if (!SIDELOADED_PLUGIN_OPTIONS.includes(flag) && !(flag === "--agent" && value?.startsWith(`${SEAT_SKILL_PLUGIN_NAME}:`))) {
      args.push(arg);
      continue;
    }
    // A plugin URL may carry a credential, and this warning is returned by the restart plan: only its option is named.
    left.push(flag === "--plugin-url" ? flag : `${flag} ${value ?? ""}`.trim());
    if (!inline) n++;
  }
  if (!left.length) return launch;
  return { ...launch, args,
    warnings: [...launch.warnings, `claude_sideload_off: not carried from the running Claude, because launch.claude_sideload is off and each loads through a plugin: ${left.join(", ")}`],
    dropped: [...new Set([...(launch.dropped ?? []), ...left.map(entry => entry.split(" ", 1)[0]!)])] };
}

/** Each settings value, including this seat's own hash-verified files; foreign files remain unknown. */
function settingsValues(args: string[], seat?: ClaudeSettingsSeat): { at: number; inline: boolean; value?: Record<string, unknown> }[] {
  const found: { at: number; inline: boolean; value?: Record<string, unknown> }[] = [];
  args.forEach((arg, at) => {
    const inline = arg.startsWith("--settings=");
    if (arg !== "--settings" && !inline) return;
    const raw = inline ? arg.slice("--settings=".length) : args[at + 1] ?? "";
    let value: Record<string, unknown> | undefined;
    try { const parsed: unknown = JSON.parse(ownClaudeSettings(raw, seat) ?? raw); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed as Record<string, unknown>; } catch { /* a foreign settings file */ }
    found.push({ at, inline, ...(value ? { value } : {}) });
  });
  return found;
}

/** Sets the seat's block (null: none) in captured arguments, keeping every other settings key.
 *  Undefined for a foreign or changed settings file, whose autoMode OpenRig can't see or change. */
function withAutoMode(args: string[], block: ClaudeAutoMode | null, seat?: ClaudeSettingsSeat): string[] | undefined {
  const found = settingsValues(args, seat);
  if (found.some(entry => !entry.value)) return undefined;
  if (!found.length) return block ? [...args, "--settings", JSON.stringify({ autoMode: block })] : args;
  const result = [...args];
  found.forEach((entry, index) => {
    const { autoMode: _dropped, ...rest } = entry.value!;
    const json = JSON.stringify(block && index === found.length - 1 ? { ...rest, autoMode: block } : rest);
    if (entry.inline) result[entry.at] = `--settings=${json}`; else result[entry.at + 1] = json;
  });
  return result;
}

/** What a seat's composed launch owns in a continuation: the allow, ask and deny lists, and OpenRig's own permission
 *  hook (the team or kernel default's Bash check, which holds that default's asks; kernel-authority.ts
 *  claudeCommandSettings). The two go together: the default's allows assume its hook. Every other permissions field
 *  (additionalDirectories, defaultMode and the like) and every other hook stay as the running process had them. */
export interface SeatPermissionPolicy { lists: Record<string, unknown>; hooks: unknown[] }
type Settings = Record<string, unknown>;
const RULE_LISTS = ["allow", "ask", "deny"] as const;
const PERMISSION_HOOK_SCRIPT = "claude-team-permissions.cjs";
const isObject = (value: unknown): value is Settings => !!value && typeof value === "object" && !Array.isArray(value);
const ruleLists = (permissions: Settings) =>
  Object.fromEntries(RULE_LISTS.filter(key => permissions[key] !== undefined).map(key => [key, permissions[key]]));
/** The launch policy OpenRig wrote as the hook's third word before it named a kind (#2640): base64 of a JSON object with
 *  exactly allow and ask string lists. claude-team-permissions.cjs still reads it for sessions launched then. */
function isEncodedLaunchPolicy(word: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(word)) return false;
  const bytes = Buffer.from(word, "base64");
  if (bytes.toString("base64") !== word) return false;
  try {
    const policy = JSON.parse(bytes.toString("utf8")) as unknown;
    const list = (value: unknown) => Array.isArray(value) && value.every(entry => typeof entry === "string");
    return isObject(policy) && Object.keys(policy).length === 2 && list(policy["allow"]) && list(policy["ask"]);
  } catch { return false; }
}

/** OpenRig's own permission hook invocation, as claudeCommandSettings writes it: `<node> <…/claude-team-permissions.cjs>
 *  <team|kernel>`, or an encoded launch policy from before #2640, each word shell-quoted. It's matched by its words, so
 *  any install path and conventional quoting count, never by a substring: a command that only names the file, or runs a
 *  longer file name, isn't OpenRig's. */
const isPermissionHookCommand = (hook: unknown): boolean => {
  if (!isObject(hook) || hook["type"] !== "command" || typeof hook["command"] !== "string") return false;
  const parsed = parseManagedClaudeNodeCommand(hook["command"]);
  const words = parsed ? [parsed.executable, ...parsed.args] : shellWords(hook["command"]);
  return words.length === 3 && /^node(?:js)?(?:\.exe)?$/.test(basename(words[0]!)) && basename(words[1]!) === PERMISSION_HOOK_SCRIPT
    && (words[2] === "team" || words[2] === "kernel" || isEncodedLaunchPolicy(words[2]!));
};
const preToolUse = (settings: Settings): unknown[] => {
  const entries = isObject(settings["hooks"]) ? settings["hooks"]["PreToolUse"] : undefined;
  return Array.isArray(entries) ? entries : [];
};
/** PreToolUse entries without OpenRig's permission hook. Only that nested hook goes: an entry keeps its other hooks
 *  and fields, and an entry left with no hooks is dropped. */
function withoutPermissionHook(entries: unknown[]): unknown[] {
  return entries.flatMap(entry => {
    if (!isObject(entry) || !Array.isArray(entry["hooks"])) return [entry];
    const hooks = entry["hooks"].filter(hook => !isPermissionHookCommand(hook));
    if (hooks.length === entry["hooks"].length) return [entry];
    return hooks.length ? [{ ...entry, hooks }] : [];
  });
}
/** The entries that carry OpenRig's permission hook, each with that hook alone. */
function permissionHookEntries(entries: unknown[]): unknown[] {
  return entries.flatMap(entry => {
    if (!isObject(entry) || !Array.isArray(entry["hooks"])) return [];
    const hooks = entry["hooks"].filter(isPermissionHookCommand);
    return hooks.length ? [{ ...entry, hooks }] : [];
  });
}

/** Settings without the rule lists and permission hook a seat's policy owns; empty containers are left out. */
function withoutPolicy(settings: Settings): Settings {
  const { permissions, hooks, ...rest } = settings;
  const result: Settings = { ...rest };
  if (isObject(permissions)) {
    const kept = Object.fromEntries(Object.entries(permissions).filter(([key]) => !(RULE_LISTS as readonly string[]).includes(key)));
    if (Object.keys(kept).length) result["permissions"] = kept;
  } else if (permissions !== undefined) result["permissions"] = permissions;
  if (isObject(hooks)) {
    const { PreToolUse: _pre, ...otherHooks } = hooks;
    const kept = withoutPermissionHook(preToolUse(settings));
    const next = kept.length ? { ...otherHooks, PreToolUse: kept } : otherHooks;
    if (Object.keys(next).length) result["hooks"] = next;
  } else if (hooks !== undefined) result["hooks"] = hooks;
  return result;
}

function withPolicy(settings: Settings, policy: SeatPermissionPolicy): Settings {
  const result: Settings = { ...settings, permissions: { ...(isObject(settings["permissions"]) ? settings["permissions"] : {}), ...policy.lists } };
  if (policy.hooks.length) {
    const hooks = isObject(settings["hooks"]) ? settings["hooks"] : {};
    result["hooks"] = { ...hooks, PreToolUse: [...preToolUse(settings), ...policy.hooks] };
  }
  return result;
}

/** Sets a seat's composed policy in captured arguments in place of the running process's, so a relaunch sends the
 *  seat's recorded rules, and the default's permission hook they depend on, rather than what it was started with.
 *  Undefined for a foreign or changed settings file, which OpenRig can't see or change. */
function withPermissions(args: string[], policy: SeatPermissionPolicy, seat?: ClaudeSettingsSeat): string[] | undefined {
  const found = settingsValues(args, seat);
  if (found.some(entry => !entry.value)) return undefined;
  if (!found.length) return [...args, "--settings", JSON.stringify(withPolicy({}, policy))];
  const result = [...args];
  found.forEach((entry, index) => {
    // The last settings value carries the policy; an earlier one keeps only what the policy doesn't own.
    const stripped = withoutPolicy(entry.value!);
    const json = JSON.stringify(index === found.length - 1 ? withPolicy(stripped, policy) : stripped);
    if (entry.inline) result[entry.at] = `--settings=${json}`; else result[entry.at + 1] = json;
  });
  return result;
}

/** The policy a composed launch's one --settings value carries, for a continuation to send instead. */
export function composedSeatPermissionPolicy(args: string[]): SeatPermissionPolicy | undefined {
  const at = args.indexOf("--settings");
  if (at < 0) return undefined;
  try {
    const settings = JSON.parse(args[at + 1]!) as unknown;
    if (!isObject(settings) || !isObject(settings["permissions"])) return undefined;
    return { lists: ruleLists(settings["permissions"]), hooks: permissionHookEntries(preToolUse(settings)) };
  } catch { return undefined; }
}

/** Whether these final arguments send exactly this policy; false when a settings file hides it. */
export function sendsSeatPermissionPolicy(args: string[], policy: SeatPermissionPolicy, seat?: ClaudeSettingsSeat): boolean {
  const found = settingsValues(args, seat);
  if (found.some(entry => !entry.value)) return false;
  const lists = found.map(entry => entry.value!["permissions"]).filter(isObject).filter(value => Object.keys(ruleLists(value)).length);
  const hooks = found.flatMap(entry => permissionHookEntries(preToolUse(entry.value!)));
  return lists.length === 1 && JSON.stringify(ruleLists(lists[0]!)) === JSON.stringify(policy.lists)
    && JSON.stringify(hooks) === JSON.stringify(policy.hooks);
}

/** The text a relaunch reports when captured settings keep it from sending the seat's recorded rules. */
export const CONTINUATION_RULES_NOT_APPLIED = "The running Claude's --settings is a file OpenRig can't read, so this seat's recorded Claude rules were not applied to this relaunch: it keeps the running process's permissions. The rules apply at the seat's next ordinary launch.";

/** The autoMode block these final arguments send: null for none, undefined when a settings file makes it unknown. */
export function sentClaudeAutoMode(args: string[], seat?: ClaudeSettingsSeat): ClaudeAutoMode | null | undefined {
  const found = settingsValues(args, seat);
  if (found.some(entry => !entry.value)) return undefined;
  const blocks = found.filter(entry => entry.value!["autoMode"] !== undefined);
  if (blocks.length > 1) return undefined;
  return (blocks[0]?.value!["autoMode"] as ClaudeAutoMode | undefined) ?? null;
}

/** Remove only named automatic allow rules from readable captured settings and native allow flags. Opaque authored
 *  settings files keep their ordinary handling. A current explicit seat policy is composed after this reconciliation. */
function withoutAllowRules(args: string[], rules: readonly string[], seat?: ClaudeSettingsSeat, effectiveSettingsOnly = false): string[] {
  if (!rules.length) return [...args];
  const removed = new Set(rules);
  const updated = [...args];
  const effectiveSettingsAt = effectiveSettingsOnly ? lastClaudeSettingsEntry(args)?.at : undefined;
  for (const entry of settingsValues(args, seat)) {
    if (effectiveSettingsOnly && entry.at !== effectiveSettingsAt) continue;
    const permissions = entry.value?.["permissions"];
    if (!isObject(permissions) || !Array.isArray(permissions["allow"])) continue;
    const allow = permissions["allow"].filter(rule => typeof rule !== "string" || !removed.has(rule));
    if (allow.length === permissions["allow"].length) continue;
    const value = JSON.stringify({ ...entry.value, permissions: { ...permissions, allow } });
    if (entry.inline) updated[entry.at] = `--settings=${value}`; else updated[entry.at + 1] = value;
  }
  const result: string[] = [];
  for (let at = 0; at < updated.length; at++) {
    const arg = updated[at]!;
    if (arg === "--allowedTools" || arg === "--allowed-tools") {
      let end = at + 1;
      while (end < updated.length && !updated[end]!.startsWith("-")) end++;
      const values = updated.slice(at + 1, end).filter(rule => !removed.has(rule));
      if (values.length || end === at + 1) result.push(arg, ...values);
      at = end - 1;
    } else if (arg.startsWith("--allowedTools=") || arg.startsWith("--allowed-tools=")) {
      if (!removed.has(arg.slice(arg.indexOf("=") + 1))) result.push(arg);
    } else result.push(arg);
  }
  return result;
}

/** `autoMode` is the block this launch sends (null: none); undefined leaves captured settings as they are.
 *  `policy` is the composed policy of a seat that records Claude rules (SeatPermissionPolicy): it replaces the running
 *  rule lists and permission hook, and the running process keeps everything else. Undefined (a seat without rules)
 *  leaves captured settings as they are, except for the automatic rules named by `replacedAllows`. */
export function resumedClaudeArguments(launch: ClaudeContinuationLaunch | undefined, fallback: string[], conversation: string, effort?: string | null, posture?: string,
  autoMode?: ClaudeAutoMode | null, seat?: ClaudeSettingsSeat, policy?: SeatPermissionPolicy, restoreReads: readonly string[] = [], replacedAllows: readonly string[] = []): string[] {
  if (!launch?.args) return fallback;
  const captured = withoutAllowRules(launch.args, replacedAllows, seat);
  const ruled = policy === undefined ? captured : withPermissions(captured, policy, seat) ?? captured;
  const args = autoMode === undefined ? ruled : withAutoMode(ruled, autoMode, seat) ?? ruled;
  // Keep restore's existing explicit seat-effort precedence.
  if (effort) {
    const at = args.findIndex(a => a === "--effort" || a.startsWith("--effort="));
    if (at >= 0) args.splice(at, args[at]!.includes("=") ? 1 : 2, "--effort", effort);
    else args.push("--effort", effort);
  }
  if (posture) {
    for (let n = args.length - 1; n >= 0; n--) {
      if (args[n] === "--permission-mode") args.splice(n, 2);
      else if (args[n]!.startsWith("--permission-mode=") || args[n] === "--dangerously-skip-permissions") args.splice(n, 1);
    }
    args.push(...posture.split(" "));
  }
  // OpenRig's own Read grants (managedRestoreReadRules), which the captured settings can predate. Claude Code adds
  // --allowedTools rules to the ones in --settings, whether inline or a file, where a second --settings would replace the
  // first (2.1.330). The flag takes several values, so it goes just before --resume. A Claude that was itself continued
  // already carries them in its captured --allowedTools, so only the missing ones are added: argv doesn't grow each time.
  return [...withAllowedRules(args, restoreReads), "--resume", conversation];
}

/** `args` with the `rules` they don't already carry in an --allowedTools, added in one more --allowedTools at the end. */
export function withAllowedRules(args: readonly string[], rules: readonly string[]): string[] {
  const carried = new Set<string>();
  args.forEach((arg, at) => {
    if (arg.startsWith("--allowedTools=") || arg.startsWith("--allowed-tools=")) carried.add(arg.slice(arg.indexOf("=") + 1));
    else if (arg === "--allowedTools" || arg === "--allowed-tools") for (let n = at + 1; n < args.length && !args[n]!.startsWith("-"); n++) carried.add(args[n]!);
  });
  const missing = rules.filter(rule => !carried.has(rule));
  return [...args, ...(missing.length ? ["--allowedTools", ...missing] : [])];
}

export function continuationPermission(launch: ClaudeContinuationLaunch): string {
  const args = launch.args ?? [], at = args.lastIndexOf("--permission-mode");
  const inline = [...args].reverse().find(a => a.startsWith("--permission-mode="));
  const mode = inline?.slice("--permission-mode=".length) ?? (at >= 0 ? args[at + 1] : undefined);
  if (args.includes("--dangerously-skip-permissions")) return mode ? "" : "--dangerously-skip-permissions";
  return mode ? `--permission-mode ${mode}` : "";
}

export function continuationChoiceNotes(launch: ClaudeContinuationLaunch | undefined, posture: string, model?: string | null,
  roster?: { rules: readonly string[]; sentArgs: string[]; seat?: ClaudeSettingsSeat }): string[] {
  if (!launch?.args) return [];
  const notes: string[] = [], running = continuationPermission(launch);
  if (running !== posture) notes.push(`The saved permission posture ${posture} replaces the running ${running || "(no explicit posture)"}.`);
  const at = launch.args.lastIndexOf("--model"), inline = [...launch.args].reverse().find(a => a.startsWith("--model="));
  const runningModel = inline?.slice("--model=".length) ?? (at >= 0 ? launch.args[at + 1] : undefined);
  if (model && model !== runningModel) notes.push(`The running model ${runningModel ?? "(no --model flag)"} is kept instead of the saved model ${model}.`);
  // Inspect the effective last settings plus native allow flags, using the launch's rule reconciliation. Ignored
  // earlier settings cannot prove a prior or retained allowance; an unreadable file alone cannot prove one either.
  if (roster?.rules.length
    && JSON.stringify(withoutAllowRules(launch.args, roster.rules, roster.seat, true)) !== JSON.stringify(launch.args)
    && JSON.stringify(withoutAllowRules(roster.sentArgs, roster.rules, roster.seat, true)) === JSON.stringify(roster.sentArgs)) {
    notes.push("This seat's permission choices no longer include the team's automatic roster edit allowance, so Claude may ask before editing the roster.");
  }
  return notes;
}
