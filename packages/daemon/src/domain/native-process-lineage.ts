import { parseWindowsProcesses, readWindowsProcessesStrict } from "./windows-process-table.js";
export { parseWindowsProcesses, readWindowsProcessesStrict } from "./windows-process-table.js";
import { isShellForeground, isWindowsShellHost } from "./shell-classifier.js";
import { EMPTY_CLAUDE_MCP_CONFIG } from "./claude-mcp.js";
import { isClaudePluginChannel } from "./claude-plugin-channels.js";
import { runAsyncSite } from "./sync-site-wrap.js";
import { readNativeExecutablePaths } from "./native-process-executable.js";
import { readNativeProcessArguments } from "./native-process-arguments.js";
import { readProcessChildrenNow, readProcessTable, readProcessTableCensusNow } from "./process-table.js";
import { parseWindowsCommandLine } from "../adapters/windows-argv.js";
import { readWindowsConsoleProcesses } from "./windows-process-facts.js";
import { recognizedWindowsClaudeScript } from "./windows-provider-command.js";
import { sameSessionFile as sameNativeFile } from "../adapters/same-session-file.js";
import { windowsScopedShellPid } from "./windows-cmd-bridge.js";


export interface NativeProcessRow {
  platform?: "win32";
  identityReadable?: false;
  ended?: true;
  pid: number;
  ppid: number;
  command: string;
  /** Exact OS argv for native processes. Claude prompt boundaries require it; Codex identity always requires it. */
  argv?: string[] | null;
  pgid?: number;
  tpgid?: number;
  executableName?: string;
  /** OS executable path, not argv[0], for otherwise unresolved Claude rows. */
  executablePath?: string;
  startedAt?: string;
  /** The run state's letter, where it was read (Linux /proc or macOS ps); `Z` is a zombie. */
  state?: string;
}

export type NativeRuntime = "claude-code" | "codex";

function tokens(command: string, limit = Infinity): string[] {
  // ps flattens argv: inline settings JSON retains its string delimiters.
  // A quote inside a name or filename is literal, not a shell span delimiter.
  // A `--settings` or `--mcp-config` JSON value keeps the spaces between its members too, as in
  // `{"env": {"A": "b"}}`: it stays one token until its braces balance. Braces inside its strings don't count, and
  // a brace that opens any other option's value is literal (#2508).
  const result: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let depth = 0;
  const append = (end: number) => {
    if (start === end) return;
    const token = command.slice(start, end);
    result.push(token[0] === '"' && token.at(-1) === '"'
      ? token.slice(1, -1) : token);
  };
  const structured = () => command.startsWith('"{', start) || command[start] === "{"
    || command.startsWith("'{", start) || command.startsWith("--settings={", start)
    || command.startsWith('--settings="', start) || command.startsWith("--mcp-config={", start)
    || command.startsWith('--mcp-config="', start);
  const jsonValue = () => command.startsWith("--settings={", start) || command.startsWith("--mcp-config={", start)
    || (command[start] === "{" && (result.at(-1) === "--settings" || result.at(-1) === "--mcp-config"));
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote !== null) {
      if (quote === '"' && char === "\\") { index += 1; continue; }
      if (char === quote) quote = null;
    } else if (char === '"' && structured()) {
      quote = char;
    } else if (char === "{" && jsonValue()) {
      depth += 1;
    } else if (char === "}" && depth > 0) {
      depth -= 1;
    } else if (/\s/.test(char) && depth === 0) {
      append(index);
      if (result.length >= limit) return result;
      start = index + 1;
    }
  }
  // Keep an unfinished structured value opaque too. Re-splitting it could
  // promote text inside settings into apparent top-level identity options.
  append(command.length);
  return result;
}

function firstToken(command: string): string {
  // Executable checks do not need to scan or allocate the rest of a process's argv.
  return tokens(command, 1)[0] ?? "";
}

function executableName(token: string): string {
  return (token.split(/[\\/]/).pop() ?? token).toLowerCase().replace(/\.exe$/, "");
}

function windowsExecutableName(token: string): string {
  return executableName(token).replace(/\.com$/, "");
}

// Other agents can share the console. Only known psmux child labels qualify for the fallback.
export function windowsClaudePaneLabel(command: string | null | undefined): "claude" | "node" | "child" | null {
  const name = windowsExecutableName(command?.trim() ?? "");
  if (name === "claude" || name === "node") return name;
  return isWindowsShellHost(name) || ["git", "reg", "termsig"].includes(name) ? "child" : null;
}

type ProcessCommand = Pick<NativeProcessRow, "command" | "platform" | "argv" | "executablePath">;

function rowArgv(row: ProcessCommand): string[] {
  return row.platform === "win32" ? parseWindowsCommandLine(row.command) : tokens(row.command);
}

function claudeExactArgv(row: ProcessCommand): string[] | null {
  if (row.platform === "win32") return rowArgv(row);
  return validNativeArgv(row) && claudeExecutable(row.argv[0]!) ? row.argv : null;
}

function claudeProcessArgs(row: ProcessCommand): string[] {
  const argv = claudeExactArgv(row) ?? rowArgv(row);
  return argv.slice(row.platform === "win32" && windowsExecutableName(row.executablePath ?? "") === "node" ? 2 : 1);
}

// The native installer resolves `claude` to this versioned path. A bare version
// number is never executable identity. A launch receipt takes precedence over
// layout recognition, so a later PATH update cannot replace that launch's binary.
function claudeExecutable(token: string, selectedExecutable?: string): boolean {
  // An observed path must match the frozen launch path, even when its basename
  // is claude. A bare process title carries no path and retains legacy token proof.
  if (selectedExecutable && token.includes("/")) return token === selectedExecutable;
  if (executableName(token) === "claude") return true; // includes native process-title spelling
  if (selectedExecutable) return token === selectedExecutable;
  return token.startsWith("/") && !token.split("/").some(part => part === "." || part === "..")
    && /\/\.local\/share\/claude\/versions\/\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(token);
}

/** Whether a process command names a Claude executable anywhere in its argv: `claude` by name, or the native
 *  installer's versioned path (whose process runs as its version, not as `claude`). */
export function commandNamesClaude(command: string): boolean {
  return tokens(command).some((token) => claudeExecutable(token));
}

// Nixpkgs packages Claude as a wrapper that execs its sibling `.claude-unwrapped`
// (wrapProgram: `.claude-wrapped`) with argv[0] inherited. Linux truncates that OS
// name to 15 bytes, so ucomm reads `.claude-unwrapp`.
const NIX_WRAPPED_CLAUDE_NAMES = [".claude-unwrapped", ".claude-wrapped"];
const TASK_COMM_LENGTH = 15;

function osNameIs(osName: string, name: string): boolean {
  return osName === name || (osName.length === TASK_COMM_LENGTH && name.startsWith(osName));
}

// Only the wrapped binary inside a claude-code store output, and when a launch froze
// its executable, only the sibling of that wrapper.
function nixWrappedClaudeExecutable(path: string, selectedExecutable?: string): boolean {
  const match = path.match(/^(\/nix\/store\/[0-9a-df-np-sv-z]{32}-claude-code(?:-[^/]+)?\/bin)\/\.claude-(?:un)?wrapped$/);
  if (!match || path.split("/").some(part => part === "." || part === "..")) return false;
  return !selectedExecutable || selectedExecutable === `${match[1]}/claude`;
}

function claudeProcess(row: NativeProcessRow, selectedExecutable?: string): boolean {
  const argv0 = firstToken(row.command);
  if (!claudeExecutable(argv0, selectedExecutable)) return false;
  const osName = row.executableName ?? "";
  if (executableName(osName) === executableName(argv0)) return true;
  // Native Claude can retain its versioned OS name while rewriting argv[0] to
  // claude, and a Nix wrapper leaves its wrapped OS name. Either name only selects
  // candidates for an OS path read; it is not proof.
  const path = row.executablePath;
  if (!needsClaudeExecutablePath(row) || !path) return false;
  if (claudeExecutable(path, selectedExecutable) && executableName(path) === executableName(osName)) return true;
  return nixWrappedClaudeExecutable(path, selectedExecutable) && osNameIs(osName, path.split("/").pop()!);
}

function needsClaudeExecutablePath(row: NativeProcessRow): boolean {
  const argv0 = firstToken(row.command);
  const osName = row.executableName ?? "";
  return claudeExecutable(argv0)
    && executableName(osName) !== executableName(argv0)
    && (/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(osName)
      || NIX_WRAPPED_CLAUDE_NAMES.some(name => osNameIs(osName, name)));
}

// A launch whose frozen file is a `#!` script (a user's wrapper that execs the real Claude) can't be recognised
// by that path: the live process runs the binary the script chose. Only when the exact-path match above finds
// nothing, such a process is Claude when the OS itself names its executable `claude` (or the versioned install
// layout) and agrees with the OS process name. A name alone is not enough: the path is read from the OS, never
// from the script, and the caller pins the fingerprint that contains it.
function claudeProcessAfterScript(row: NativeProcessRow): boolean {
  const path = row.executablePath;
  if (!path || !path.startsWith("/") || path.split("/").some(part => part === "." || part === "..")) return false;
  // The OS name is the file's own name, or `claude`, which the native installer's versioned binary sets for itself when
  // a launcher execs it through its `claude` symlink (#2341).
  const osName = executableName(row.executableName ?? "");
  return claudeExecutable(firstToken(row.command)) && claudeExecutable(path)
    && (executableName(path) === osName || osName === "claude");
}

// The rows whose OS path the script rule reads: a foreground process whose argv[0] is a path named `claude` and
// whose OS name is `claude`. A bare `claude` title carries no path and keeps today's result without a read.
function mayBeClaudeAfterScript(row: NativeProcessRow): boolean {
  const argv0 = firstToken(row.command);
  return argv0.startsWith("/") && executableName(argv0) === "claude" && executableName(row.executableName ?? "") === "claude"
    && row.pgid !== undefined && row.pgid > 0 && row.pgid === row.tpgid;
}

function commandUsesExpectedToken(row: NativeProcessRow, runtime: NativeRuntime, expectedToken: string): boolean {
  // The legacy lineage search can match a fork's parent; strict proof below still requires the fork's own identity.
  if (runtime !== "claude-code") return false;
  const exact = claudeExactArgv(row);
  const argv = exact ?? rowArgv(row);
  const executableIndex = argv.findIndex((token) => claudeExecutable(token));
  if (executableIndex < 0) return false;
  const parsed = claudeArgvIds(argv.slice(executableIndex + 1), exact !== null);
  if (!parsed) return false;
  return parsed.fork ? parsed.ids.resume === expectedToken || parsed.ids["session-id"] === expectedToken
    : claudeArgvIdentity(parsed.ids, false) === expectedToken;
}

// Interactive options can appear before or after `resume`/`fork`. Their values
// (including a model or directory named "resume") are never positionals.
const CODEX_OPTIONS_WITH_VALUES = new Set([
  "-a", "--ask-for-approval", "-c", "--config", "-m", "--model",
  "-p", "--profile", "-s", "--sandbox", "-C", "--cd", "--add-dir",
  "--enable", "--disable", "--local-provider",
  "--remote", "--remote-auth-token-env",
]);

// Unlike the single-value options, --image/-i consumes consecutive values until
// another option or `--` (Codex SharedCliOptions.images: num_args = 1..).
function codexOptionEnd(args: string[], index: number): number {
  const arg = args[index]!;
  if (arg === "-i" || arg === "--image") {
    let end = index + 1;
    while (end < args.length && !args[end]!.startsWith("-")) end += 1;
    return end;
  }
  return index + (CODEX_OPTIONS_WITH_VALUES.has(arg) ? 2 : 1);
}

// undefined is another command; null is the requested command without an exact token.
function codexConversationToken(args: string[], subcommand: "resume" | "fork", exactArgv = false): string | null | undefined {
  let resumeIndex = -1;
  for (let index = 0; index < args.length;) {
    const arg = args[index]!;
    if (arg === "--") break; // Everything after this is the fresh launch's prompt.
    if (arg.startsWith("-")) { index = codexOptionEnd(args, index); continue; }
    if (arg === subcommand) resumeIndex = index;
    break;
  }
  if (resumeIndex < 0) return undefined;
  const resumeArgs = args.slice(resumeIndex + 1);
  let index = 0;
  let conversation: string | null = null;
  let last = false;
  while (index < resumeArgs.length) {
    const arg = resumeArgs[index]!;
    if (arg === "--") { conversation ??= resumeArgs[index + 1] ?? null; break; }
    if (arg === "--last") last = true;
    if (arg.startsWith("-")) { index = codexOptionEnd(resumeArgs, index); continue; }
    // A flattened ps command cannot tell a quoted prompt from several argv entries. Exact
    // argv can: keep scanning for a real --last after a prompt, while a literal --last
    // inside one prompt argument never equals the option.
    if (conversation !== null) { if (!exactArgv) break; index += 1; continue; }
    conversation = arg;
    index += 1;
  }
  // Both Codex finalizers treat --last's positional as the prompt. Scan past
  // the first positional because a real --last may follow the session id.
  return last ? null : conversation;
}

/** A `ps` command line split the way identity proof splits it. */
export function processArgv(command: string): string[] {
  return tokens(command);
}

/** The conversation a Claude command line names (--resume, --session-id, or a fork's own --session-id);
 *  null when it names none or can't be parsed as one. */
export function claudeCommandSessionToken(command: string | ProcessCommand): string | null {
  const row = typeof command === "string" ? { command } : command;
  return claudeSessionToken(claudeProcessArgs(row), claudeExactArgv(row) !== null);
}

/** The conversation a Codex command line resumes: its token, null for a resume naming none, undefined
 *  when the command is not a resume at all (a fresh `codex -C …`). */
export function codexCommandResumeToken(command: string): string | null | undefined {
  return codexConversationToken(tokens(command).slice(1), "resume");
}

/** The native process's own resume identity. Flattened ps text is never positive proof. */
export function codexProcessResumeToken(row: Pick<NativeProcessRow, "argv"> & Partial<NativeProcessRow>): string | null | undefined {
  const argv = codexProcessArgv(row);
  return argv ? codexConversationToken(argv.slice(1), "resume", true) : undefined;
}

function validNativeArgv(row: Pick<NativeProcessRow, "argv"> & Partial<NativeProcessRow>): row is { argv: string[] } {
  let bytes = 0;
  return Array.isArray(row.argv) && row.argv.length > 0 && row.argv.length <= 4096
    && typeof row.argv[0] === "string" && row.argv[0].length > 0
    && row.argv.every(arg => typeof arg === "string" && !arg.includes("\0")
      && (bytes += Buffer.byteLength(arg)) <= 1024 * 1024);
}

/** Exact, bounded argv from a process whose argv[0] also names Codex. No ps-text fallback. */
export function codexProcessArgv(row: Pick<NativeProcessRow, "argv"> & Partial<NativeProcessRow>): string[] | null {
  if (row.platform === "win32" && row.command && row.executablePath) {
    const argv = parseWindowsCommandLine(row.command);
    const normalize = (value: string) => value.replace(/\//g, "\\").toLowerCase();
    return argv[0] && normalize(argv[0]) === normalize(row.executablePath)
      && windowsExecutableName(argv[0]) === "codex" && validNativeArgv({ argv }) ? argv : null;
  }
  return validNativeArgv(row) && executableName(row.argv[0]!) === "codex" ? row.argv : null;
}

type ClaudeArgvIds = { resume: string | null; "session-id": string | null };

// OPR.0.7.0.9: a seat's launch additions, read the same way by both selectors. The options OpenRig already emitted
// (`--model`, `--effort`, `--name`, `--permission-mode`, `--settings`) keep each selector's earlier handling exactly.
// Returns the index of the option's last value token; null when its value is missing or malformed (no positive proof);
// undefined when the argument isn't `--agent` or `--append-system-prompt-file`. `--agent` takes one registered-name
// token. `ps` joins argv with spaces, so the prompt file's path runs to the next `--` option; OpenRig launches only a
// path that reads back that way (`claudePathBounds`), so a value token opening with `--` or a settings-like `{` ends it.
const CLAUDE_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const opensSpan = (token: string): boolean => token.startsWith("--") || /^["']?\{/.test(token);
// Only the empty configuration OpenRig emits is understood here. Unknown MCP paths/configs
// still cannot supply positive session proof, and JSON contents never become identity options.
function claudeMcpValueEnd(args: string[], index: number): number | null | undefined {
  const arg = args[index]!;
  if (arg === "--strict-mcp-config") return index;
  if (arg === "--mcp-config") return args[index + 1] === EMPTY_CLAUDE_MCP_CONFIG ? index + 1 : null;
  if (arg.startsWith("--mcp-config=")) return arg.slice("--mcp-config=".length) === EMPTY_CLAUDE_MCP_CONFIG ? index : null;
  return undefined;
}

function claudeAdditionValueEnd(args: string[], index: number): number | null | undefined {
  const arg = args[index]!;
  const inline = arg.match(/^(--agent|--append-system-prompt-file)=([\s\S]*)$/);
  const flag = inline ? inline[1]! : arg;
  if (flag !== "--agent" && flag !== "--append-system-prompt-file") return undefined;
  const value = inline ? inline[2]! : args[index + 1];
  if (!value || value.startsWith("-")) return null;
  if (flag === "--agent" && !CLAUDE_AGENT_NAME.test(value)) return null;
  let end = inline ? index : index + 1;
  if (flag === "--append-system-prompt-file") {
    while (end + 1 < args.length && !opensSpan(args[end + 1]!)) end += 1;
  }
  return end;
}

/** Whether a path passed as `--append-system-prompt-file` reads back from `ps` as exactly that one value: its tokens
 *  don't open with `-`/`--` or a settings-like `{`, so both identity selectors find where it ends. The launch-time check. */
export function claudePathBounds(path: string): boolean {
  const parts = tokens(path);
  return parts.length > 0 && parts.join(" ") === path.trim() && !parts[0]!.startsWith("-") && !parts.some(opensSpan);
}

// #2044: a seat's plugin channels, read the same way by both selectors. Claude's `--channels` is variadic: it takes
// every following value up to the next option, and OpenRig passes one or more `plugin:<name>@<marketplace>` entries
// there. Every value must be such an entry, so a bare word or a `server:` entry after the option is no proof;
// `--channels=<entry>` carries one entry. Returns the index of the last value; null when there is none or one isn't an
// entry; undefined when the argument isn't the option.
function claudeChannelsValueEnd(args: string[], index: number): number | null | undefined {
  const arg = args[index]!;
  if (arg.startsWith("--channels=")) return isClaudePluginChannel(arg.slice("--channels=".length)) ? index : null;
  if (arg !== "--channels") return undefined;
  let end = index;
  while (end + 1 < args.length && !args[end + 1]!.startsWith("-")) {
    if (!isClaudePluginChannel(args[end + 1])) return null;
    end += 1;
  }
  return end > index ? end : null;
}

// A launcher's restrictions, read the same way by both selectors: neither names a conversation. `--setting-sources`
// takes one comma-separated list of Claude's three sources. `--disallowedTools` is variadic and takes every following
// value up to the next option. Only bare tool names are read: `ps` drops argument boundaries, so text inside a rule such
// as `Bash(...)` could pass for an identity option, and a rule stays no proof. Returns the index of the last value;
// null when a value is missing or isn't one of these; undefined when the argument is neither option.
const CLAUDE_SETTING_SOURCES = /^(?:user|project|local)(?:,(?:user|project|local))*$/;
const CLAUDE_TOOL_NAMES = /^(?:[A-Za-z][A-Za-z0-9_-]*\*?(?:,|$))+$/;

function claudeRestrictionValueEnd(args: string[], index: number): number | null | undefined {
  const match = args[index]!.match(/^(--setting-sources|--disallowedTools|--disallowed-tools)(?:=(.*))?$/);
  if (!match) return undefined;
  const [, flag, inline] = match;
  const valid = flag === "--setting-sources" ? CLAUDE_SETTING_SOURCES : CLAUDE_TOOL_NAMES;
  if (inline !== undefined) return valid.test(inline) ? index : null;
  if (flag === "--setting-sources") return valid.test(args[index + 1] ?? "") ? index + 1 : null;
  let end = index;
  while (end + 1 < args.length && !args[end + 1]!.startsWith("-")) {
    if (!valid.test(args[end + 1]!)) return null;
    end += 1;
  }
  return end > index ? end : null;
}

// #4109: OpenRig's own restore Read grants, which a continuation adds as `--allowedTools` values just before `--resume`
// (resumedClaudeArguments, from managedRestoreReadRules). Read the same way by both selectors; none names a conversation.
// Only OpenRig's exact form is read: `Read(/` and an absolute path in OpenRig's escaping, where every `\ * ? [ ] ( ) ! { }`
// of the path is backslash-escaped and only OpenRig's own `*` wildcards stay bare, closed by the first unescaped `)`.
// #4806: the same continuation also adds its roster Edit rule. Only that exact suffix and a literal absolute directory
// are read; other Edit rules stay unproved. This changes option consumption, never the identity or process checks.
// `ps` drops argument boundaries, so a path with a space spans tokens; a token inside a grant that opens with `-` leaves
// it unread, so no text there can pass for an identity option. Any other rule (Bash, relative, other Edit targets, unescaped)
// and a bare tool name stay no proof. Returns the index of the last value; null when a value is missing or isn't
// OpenRig's form; undefined when the argument isn't `--allowedTools`.
const OPENRIG_READ_GRANT = /^Read\(\/\/(?:\\[\\*?[\]()!{}]|[^\\?[\]()!{}])*\)$/;
const OPENRIG_ROSTER_GRANT = /^Edit\(\/(?:\/|[A-Za-z]:\/)(?:(?:\\[\\*?[\]()!{}]|[^\\*?[\]()!{}])*\/)?rosters\/\*\.json\)$/;
const openrigOwnGrant = (value: string): boolean => OPENRIG_READ_GRANT.test(value) || OPENRIG_ROSTER_GRANT.test(value);
const closesGrant = (token: string): boolean => token.endsWith(")") && (token.slice(0, -1).match(/\\*$/)![0].length % 2 === 0);

function claudeOwnGrantsEnd(args: string[], index: number): number | null | undefined {
  const match = args[index]!.match(/^(?:--allowedTools|--allowed-tools)(?:=([\s\S]*))?$/);
  if (!match) return undefined;
  if (match[1] !== undefined) return openrigOwnGrant(match[1]) ? index : null;
  let end = index;
  while (end + 1 < args.length && !args[end + 1]!.startsWith("-")) {
    let last = end + 1;
    while (!closesGrant(args[last]!)) {
      last += 1;
      if (last >= args.length || args[last]!.startsWith("-")) return null;
    }
    if (!openrigOwnGrant(args.slice(end + 1, last + 1).join(" "))) return null;
    end = last;
  }
  return end > index ? end : null;
}

/** The conversation a parsed Claude argv names. A fork's --resume names its parent, so with
 *  --fork-session only the fork's own --session-id names it, and both must be present. Without
 *  --fork-session one identity names it and two prove nothing. undefined: no positive proof. */
function claudeArgvIdentity(ids: ClaudeArgvIds, fork: boolean): string | null | undefined {
  if (fork) return ids.resume !== null && ids["session-id"] !== null ? ids["session-id"] : undefined;
  if (ids.resume !== null && ids["session-id"] !== null) return undefined;
  return ids.resume ?? ids["session-id"];
}

// Managed fresh/resume/fork launches name the current Claude identity explicitly.
// Claude flags that take no value, so a launcher can add them without hiding the session it names (#2341: a seat's
// launcher that adds --no-chrome). Claude's own help lists them as switches (2.1.282). #4549: a launch wrapper that
// execs the binary may also add --allow-dangerously-skip-permissions and repeat argv[0] as a positional token; neither
// names a conversation, so both parsers skip them (claudeWrapperToken).
const CLAUDE_SWITCH_FLAGS: ReadonlySet<string> = new Set([
  "--chrome", "--no-chrome", "--allow-dangerously-skip-permissions", "--verbose",
]);

// Claude 2.1.330 --help: exact OS argv preserves value boundaries, so launch-only values are opaque.
// Keep flattened ps text on the existing readers below. Conversation selectors (continue/from-pr/cloud/teleport)
// are deliberately absent: consuming their values would not establish which conversation they selected.
const CLAUDE_EXACT_VALUE_FLAGS = new Map<string, "one" | "optional" | "many">([
  ...["--agent", "--agents", "--append-system-prompt", "--autocompact", "--debug-file", "--effort",
    "--environment", "--fallback-model", "--input-format", "--json-schema", "--max-budget-usd", "--model",
    "-n", "--name", "--output-format", "--permission-mode", "--permission-prompts", "--plugin-dir", "--plugin-url",
    "--remote-control-session-name-prefix", "--setting-sources", "--settings", "--system-prompt",
    "--system-prompt-snapshot", "--advisor", "--append-system-prompt-file"].map(flag => [flag, "one"] as const),
  ...["-d", "--debug", "--prompt-suggestions", "--remote-control", "-w", "--worktree"].map(flag => [flag, "optional"] as const),
  ...["--add-dir", "--allowedTools", "--allowed-tools", "--betas", "--disallowedTools", "--disallowed-tools",
    "--file", "--mcp-config", "--tools"].map(flag => [flag, "many"] as const),
]);
// Background dispatch (--bg/--background) can copy a running resume into a new ID; it is not identity-neutral.
const CLAUDE_EXACT_SWITCH_FLAGS: ReadonlySet<string> = new Set([
  "--ax-screen-reader", "--bare", "--brief", "--desktop", "--disable-slash-commands",
  "--exclude-dynamic-system-prompt-sections", "--forward-subagent-text", "--ide", "--include-hook-events",
  "--include-partial-messages", "--no-session-persistence", "-p", "--print", "--replay-user-messages",
  "--restricted", "--safe-mode", "--strict-mcp-config", "--tmux",
]);

/** Shared exact-argv option boundaries; required values remain opaque even when they look like options. */
export function claudeExactOptionEnd(args: string[], index: number): number | null | undefined {
  const arg = args[index]!, flag = arg.split("=", 1)[0]!;
  if (CLAUDE_EXACT_SWITCH_FLAGS.has(arg)) return index;
  const arity = CLAUDE_EXACT_VALUE_FLAGS.get(flag);
  if (!arity) return undefined;
  const inline = arg.includes("=");
  if (arity === "optional") return !inline && args[index + 1] !== undefined && !args[index + 1]!.startsWith("-") ? index + 1 : index;
  // A required value is one argument even when it starts with a dash (for example a literal system prompt).
  if (!inline && args[index + 1] === undefined) return null;
  let end = inline ? index : index + 1;
  if (arity === "many") while (args[end + 1] !== undefined && !args[end + 1]!.startsWith("-")) end += 1;
  return end;
}

function claudeWrapperToken(arg: string): boolean {
  return CLAUDE_SWITCH_FLAGS.has(arg) || (!arg.startsWith("-") && claudeExecutable(arg));
}

function claudeSessionToken(args: string[], exact = false): string | null {
  const parsed = claudeArgvIds(args, exact);
  return parsed ? claudeArgvIdentity(parsed.ids, parsed.fork) ?? null : null;
}

/** #3044: the conversation a Claude fork launch forked from: the `--resume` of a command line that also carries
 *  `--fork-session` and the fork's own `--session-id`, read by the same parser as its identity; null when it is no
 *  fork the identity proof accepts or can't be parsed. */
export function claudeCommandForkParent(command: string | ProcessCommand): string | null {
  const row = typeof command === "string" ? { command } : command;
  const parsed = claudeArgvIds(claudeProcessArgs(row), claudeExactArgv(row) !== null);
  return parsed?.fork && parsed.ids["session-id"] !== null ? parsed.ids.resume : null;
}

// A prompt is one trailing OS argument, optionally after --. Flattened ps text cannot establish that boundary.
function trailingClaudePrompt(args: string[], index: number, exact: boolean): boolean {
  return exact && ((index === args.length - 1 && !args[index]!.startsWith("-"))
    || (args[index] === "--" && index === args.length - 2));
}

function claudeArgvIds(args: string[], exact = false): { ids: ClaudeArgvIds; fork: boolean } | null {
  const ids: ClaudeArgvIds = { resume: null, "session-id": null };
  let fork = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (index === 0 && /^\(\d+\.\d+\.\d+[^)]*\)$/.test(arg)) continue;
    const exactEnd = exact ? claudeExactOptionEnd(args, index) : undefined;
    if (exactEnd === null) return null;
    if (exactEnd !== undefined) { index = exactEnd; continue; }
    if (arg === "--settings" || arg === "--advisor") {
      const value = args[++index];
      if (!value || value.startsWith("-")) return null;
      continue;
    }
    if (arg.startsWith("--advisor=")) {
      const value = arg.slice("--advisor=".length);
      if (!value || value.startsWith("-")) return null;
      continue;
    }
    if (arg === "--remote-control") {
      if (args[index + 1] && !args[index + 1]!.startsWith("-")) index += 1;
      continue;
    }
    if (["--permission-mode", "--model", "--name", "--effort"].includes(arg)) { index += 1; continue; }
    if (/^--(?:permission-mode|model|name|settings|effort)=/.test(arg)
      || arg.startsWith("--remote-control=") || arg === "--dangerously-skip-permissions"
      || claudeWrapperToken(arg)) continue;
    const mcpEnd = claudeMcpValueEnd(args, index);
    if (mcpEnd === null) return null;
    if (mcpEnd !== undefined) { index = mcpEnd; continue; }
    const additionEnd = claudeAdditionValueEnd(args, index);
    if (additionEnd === null) return null;
    if (additionEnd !== undefined) { index = additionEnd; continue; }
    const channelsEnd = claudeChannelsValueEnd(args, index);
    if (channelsEnd === null) return null;
    if (channelsEnd !== undefined) { index = channelsEnd; continue; }
    const restrictionEnd = claudeRestrictionValueEnd(args, index);
    if (restrictionEnd === null) return null;
    if (restrictionEnd !== undefined) { index = restrictionEnd; continue; }
    const grantsEnd = claudeOwnGrantsEnd(args, index);
    if (grantsEnd === null) return null;
    if (grantsEnd !== undefined) { index = grantsEnd; continue; }
    if (arg === "--fork-session") { fork = true; continue; }
    const identity = arg.match(/^--(session-id|resume)(?:=(.*))?$/);
    if (!identity) {
      if (trailingClaudePrompt(args, index, exact)) break;
      return null; // Unknown options or unbounded positional text prove nothing.
    }
    const kind = identity[1] as keyof ClaudeArgvIds;
    const value = identity[2] ?? args[++index];
    if (ids[kind] !== null || !value || value.startsWith("-")) return null;
    ids[kind] = value;
  }
  return { ids, fork };
}

// Delivery-only reading of a Claude argv. Like the strict selector, it accepts
// launch-only --settings. null: the argv parsed and names no session.
// "unparsed": an argument was not recognised, so the argv proves nothing.
function claudeSessionIdentity(args: string[], exact = false): string | null | { unparsed: true } {
  const unparsed = { unparsed: true } as const;
  const ids: ClaudeArgvIds = { resume: null, "session-id": null };
  let fork = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (index === 0 && /^\(\d+\.\d+\.\d+[^)]*\)$/.test(arg)) continue;
    const exactEnd = exact ? claudeExactOptionEnd(args, index) : undefined;
    if (exactEnd === null) return unparsed;
    if (exactEnd !== undefined) { index = exactEnd; continue; }
    if (["--permission-mode", "--model", "--name", "--settings", "--effort", "--advisor"].includes(arg)) {
      const value = args[++index];
      if (!value || value.startsWith("-")) return unparsed;
      continue;
    }
    if (arg.startsWith("--advisor=")) {
      const value = arg.slice("--advisor=".length);
      if (!value || value.startsWith("-")) return unparsed;
      continue;
    }
    if (arg === "--remote-control") {
      if (args[index + 1] && !args[index + 1]!.startsWith("-")) index += 1;
      continue;
    }
    if (/^--(?:permission-mode|model|name|settings|effort)=/.test(arg)
      || arg.startsWith("--remote-control=") || arg === "--dangerously-skip-permissions"
      || claudeWrapperToken(arg)) continue;
    const mcpEnd = claudeMcpValueEnd(args, index);
    if (mcpEnd === null) return unparsed;
    if (mcpEnd !== undefined) { index = mcpEnd; continue; }
    const additionEnd = claudeAdditionValueEnd(args, index);
    if (additionEnd === null) return unparsed;
    if (additionEnd !== undefined) { index = additionEnd; continue; }
    const channelsEnd = claudeChannelsValueEnd(args, index);
    if (channelsEnd === null) return unparsed;
    if (channelsEnd !== undefined) { index = channelsEnd; continue; }
    const restrictionEnd = claudeRestrictionValueEnd(args, index);
    if (restrictionEnd === null) return unparsed;
    if (restrictionEnd !== undefined) { index = restrictionEnd; continue; }
    const grantsEnd = claudeOwnGrantsEnd(args, index);
    if (grantsEnd === null) return unparsed;
    if (grantsEnd !== undefined) { index = grantsEnd; continue; }
    if (arg === "--fork-session") { fork = true; continue; }
    const identity = arg.match(/^--(session-id|resume)(?:=(.*))?$/);
    if (!identity) {
      if (trailingClaudePrompt(args, index, exact)) break;
      return unparsed;
    }
    const kind = identity[1] as keyof ClaudeArgvIds;
    const value = identity[2] ?? args[++index];
    if (ids[kind] !== null || !value || value.startsWith("-")) return unparsed;
    ids[kind] = value;
  }
  const named = claudeArgvIdentity(ids, fork);
  return named === undefined ? unparsed : named;
}

const DELETED_WITNESS = " (deleted)";

/** A Claude process with a present executable witness: `claudeProcess`, or a native
 * or Nix Claude whose Linux witness is its unlinked binary (`<path> (deleted)` after
 * an upgrade or garbage collection) and whose stripped path passes `claudeProcess`.
 * Kept out of `claudeProcess` itself, which delivery also uses. Any other present
 * path that does not match stays unverified. */
function witnessedClaudeRow(row: NativeProcessRow): boolean {
  return claudeProcess(row) || (needsClaudeExecutablePath(row) && row.executablePath?.endsWith(DELETED_WITNESS) === true
    && claudeProcess({ ...row, executablePath: row.executablePath.slice(0, -DELETED_WITNESS.length) }));
}

/** A Claude runtime where only main's result is kept: a witnessed Claude, or a
 * native or Nix Claude (argv0 claude, a version or Nix OS name) whose witness is
 * unavailable (unreadable, exited or over budget). Used for the parent role and the
 * intermediate stop only, never to recognise a child that refuses its launcher or
 * takes the proof. */
function claudeRuntimeRow(row: NativeProcessRow): boolean {
  return witnessedClaudeRow(row) || unwitnessedClaudeRow(row);
}

/** A native or Nix Claude (argv0 claude, a version or Nix OS name) whose executable witness is missing from this
 * sample (unreadable, timed out or over budget). The proof does not count it, but a later sample may. */
export function unwitnessedClaudeRow(row: NativeProcessRow): boolean {
  return needsClaudeExecutablePath(row) && row.executablePath === undefined;
}

/** Verified Claude runtimes that `parent` starts directly (same process group,
 * no shell or other Claude runtime between), keyed by the conversation each
 * names. A child counts only on a present executable witness
 * (`witnessedClaudeRow`), never on an argument that mentions claude, and only an
 * explicitly parsed `--session-id`/`--resume` names one: an opaque or unparsed
 * child names nothing. The lowest pid wins, so row order cannot change it. */
function directClaudeChildren(parent: NativeProcessRow, processes: NativeProcessRow[], byPid: Map<number, NativeProcessRow>): Map<string, NativeProcessRow> {
  const children = new Map<string, NativeProcessRow>();
  if (parent.pgid === undefined) return children;
  const isShell = (row: NativeProcessRow) => isShellForeground(executableName(firstToken(row.command).replace(/^-/, "")));
  for (const row of processes) {
    if (row === parent || row.pgid !== parent.pgid || !witnessedClaudeRow(row)) continue;
    const identity = claudeSessionIdentity(claudeProcessArgs(row), claudeExactArgv(row) !== null);
    if (typeof identity !== "string") continue;
    const seen = new Set<number>();
    let current = byPid.get(row.ppid);
    while (current && !seen.has(current.pid)) {
      if (current.pid === parent.pid) {
        const known = children.get(identity);
        if (!known || row.pid < known.pid) children.set(identity, row);
        break;
      }
      // A child of an intermediate runtime belongs to that runtime, not to parent.
      if (isShell(current) || claudeRuntimeRow(current)) break;
      seen.add(current.pid);
      current = byPid.get(current.ppid);
    }
  }
  return children;
}

/** Parents main already accepts as a Claude runtime, for keeping main's result
 * when a child names another conversation: a Claude runtime by OS evidence
 * (`claudeRuntimeRow`); Node (OS name node or unknown) with a Claude executable
 * among its arguments, which is main's own match and is kept for compatibility,
 * not as runtime evidence (it never feeds child recognition); or an older row
 * with no OS name whose argv0 is claude. A shell script launcher and a helper
 * whose argv merely mentions claude are not runtimes. */
function claudeRuntimeParent(row: NativeProcessRow): boolean {
  if (claudeRuntimeRow(row)) return true;
  const [argv0 = "", ...args] = tokens(row.command);
  if (executableName(argv0) === "node" && args.some((arg) => claudeExecutable(arg))
    && (row.executableName === undefined || executableName(row.executableName) === "node")) return true;
  return row.executableName === undefined && claudeExecutable(argv0);
}

/** Require a live process in the pane's own lineage whose argv names both the
 * declared runtime and the exact native resume identity. For Claude, one search also accepts a
 * recorded rotation (#1077): the process that qualified it, naming the token it was launched on,
 * with no Claude beneath it in its foreground process group. */
export function findExactNativeResumeProcess(
  processes: NativeProcessRow[],
  panePid: number,
  runtime: string | null,
  expectedToken: string,
  rotation?: ClaudeResumeRotation | null,
): NativeProcessRow | null {
  if (runtime === "codex") return selectNativeProcess(processes, panePid, expectedToken, true)?.process ?? null;
  if (runtime !== "claude-code") return null;
  const byParent = new Map<number, NativeProcessRow[]>();
  for (const process of processes) {
    const children = byParent.get(process.ppid) ?? [];
    children.push(process);
    byParent.set(process.ppid, children);
  }
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const queue = [panePid];
  const visited = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    const process = byPid.get(pid);
    if (process && commandUsesExpectedToken(process, runtime, expectedToken)) {
      const deeper = directClaudeChildren(process, processes, byPid);
      const exact = deeper.get(expectedToken);
      // A deeper runtime naming the token is the proof process, returned directly so
      // the descent never stops at a helper. The pane root keeps its own row: pane
      // identity stays the root, as on main.
      if (exact) return pid === panePid ? process : exact;
      // A launcher that is not itself a Claude runtime is refused only when a
      // deeper runtime positively names another conversation; its subtree
      // is that runtime chain, so nothing below it is searched. A verified Claude
      // on the token keeps its proof: ps cannot tell a launcher binary over the
      // real Claude from a real Claude that started a child Claude.
      if (claudeRuntimeParent(process) || deeper.size === 0) return process;
      continue;
    }
    // #1077: a recorded rotation, as a separate clause. Only a process that does not name the stored
    // token reaches it (the clause above returns or refuses every one that does), and it is
    // accepted only as the launch-observed process with no Claude runtime beneath it.
    if (process && rotationProcess(process, rotation) && commandUsesExpectedToken(process, runtime, rotation!.token)
      && !claudeBeneath(process, byParent)) return process;
    for (const child of byParent.get(pid) ?? []) queue.push(child.pid);
  }
  return null;
}

/** Whether a Claude process runs beneath `top` in its foreground process group: the deepest Claude
 *  receives input, so `top`'s argv no longer says which conversation the seat holds. */
function claudeBeneath(top: NativeProcessRow, byParent: Map<number, NativeProcessRow[]>): boolean {
  const queue = [...(byParent.get(top.pid) ?? [])];
  const seen = new Set<number>([top.pid]);
  while (queue.length > 0) {
    const row = queue.shift()!;
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    // An unknown process group may be the foreground one; a foreground group of -1 or 0 is unknown.
    const foreground = row.pgid === undefined || top.tpgid === undefined || top.tpgid <= 0 || row.pgid === top.tpgid;
    if (foreground && mayBeClaudeRuntime(row)) return true;
    queue.push(...(byParent.get(row.pid) ?? []));
  }
  return false;
}

/** Any process that may be a Claude runtime. This only refuses a proof, so it is broader than the
 *  identity check: a verified native Claude, any argv0 naming claude (including an older entry with
 *  no OS executable name), and Node with any argument naming a Claude executable or the npm
 *  package's cli.js/cli.mjs. Node's own options are not parsed, so none can hide the script. */
function mayBeClaudeRuntime(row: NativeProcessRow): boolean {
  if (claudeProcess(row)) return true;
  const argv0 = firstToken(row.command);
  if (claudeExecutable(argv0)) return true;
  return executableName(argv0) === "node"
    && tokens(row.command).slice(1).some(arg => claudeExecutable(arg) || /\/@anthropic-ai\/claude-code\/cli\.m?js$/.test(arg));
}

/** The same OS observation serves menu input, restore proof and periodic identity.
 * Older callers may carry only pid/ppid/command; that is insufficient positive Codex proof. */
export async function listNativeProcesses(options: { claudeLaunchPaths?: boolean; frozenExecutable?: string } = {}): Promise<NativeProcessRow[]> {
  try { return await listNativeProcessesOrThrow(options); } catch { return []; }
}

/** The same listing, but a failed enumeration rejects instead of reading as an empty table. A caller that shares or
 *  reuses one listing needs this: an empty array is a legitimate success, so it cannot also mean "failed".
 *  `fresh` begins a new OS read instead of joining a table sample that started before this call. */
export async function listNativeProcessesOrThrow(options: { claudeLaunchPaths?: boolean; frozenExecutable?: string; fresh?: boolean } = {}): Promise<NativeProcessRow[]> {
  if (process.platform === "win32") return readWindowsProcessesStrict();
  const rows = await runAsyncSite("codex.runtime.list_processes",
    options.fresh ? () => readProcessTableCensusNow().then(census => census.rows) : readProcessTable);
  return enrichNativeProcesses(rows, options);
}

/** A fresh read for previews that need to distinguish omitted processes from an empty observation. */
export async function listNativeProcessCensus() {
  const census = await runAsyncSite("codex.runtime.list_processes", readProcessTableCensusNow);
  if (process.platform === "win32") return census;
  // A foreground Codex binary can be a child of its npm launcher. Include only those possible
  // parents in the existing batched reads, so both samples cover the launcher's identity too.
  const codexParents = new Set(census.rows.filter(row => row.executableName === "codex" && row.pgid && row.pgid > 0 && row.pgid === row.tpgid)
    .map(row => row.ppid));
  return { ...census, rows: await enrichNativeProcesses(census.rows, {}, codexParents) };
}

async function enrichNativeProcesses(
  sampledRows: NativeProcessRow[],
  options: { claudeLaunchPaths?: boolean; frozenExecutable?: string },
  codexParents?: ReadonlySet<number>,
): Promise<NativeProcessRow[]> {
  // Copies: the table can be shared with concurrent readers, and executable paths are added below.
  const rows = sampledRows.map(row => ({ ...row }));
  // `claudeLaunchPaths`: the caller is proving a launch through a `#!` script, which needs the OS path of the
  // foreground path-named Claude too. `frozenExecutable`: the caller is proving a launch that froze that file (the
  // installer's symlink resolved to its versioned file), which needs the path only of a path-named Claude whose
  // argv[0] isn't already the file; an exact launch is proved without it, and a helper timeout can't change its
  // fingerprint. Every other listing skips that read (on macOS it starts a helper process).
  const candidates = rows.filter(row => (row.executableName === "MainThread" && codexParents?.has(row.pid))
    || needsClaudeExecutablePath(row) || (mayBeClaudeAfterScript(row) && (options.claudeLaunchPaths === true
    || (!!options.frozenExecutable && firstToken(row.command) !== options.frozenExecutable))));
  if (candidates.length > 0) {
    const paths = await readNativeExecutablePaths(candidates.map(row => row.pid));
    for (const row of candidates) row.executablePath = paths.get(row.pid);
  }
  // Linux argv was captured with this same /proc table sample; never read real /proc
  // again after a caller has selected a fixture or alternate process-table root.
  // Only foreground rows can be selected below. Read their argument boundaries in the existing macOS batch;
  // Claude's positional prompt cannot be reconstructed from ps text. Background processes need no helper read.
  const argumentCandidates = process.platform === "darwin"
    ? rows.filter(row => (row.executableName === "codex" || mayBeClaudeRuntime(row)
      || (row.executableName === "node" && codexParents?.has(row.pid)))
      && row.pgid !== undefined && row.pgid > 0 && row.pgid === row.tpgid)
      // Preserve Codex's place in the bounded reader when adding Claude candidates.
      .sort((a, b) => Number(b.executableName === "codex") - Number(a.executableName === "codex"))
    : [];
  if (argumentCandidates.length > 0) {
    // A failed or timed-out helper read loses argv evidence, not the process table.
    // The foreground Codex still participates in delivery's uniqueness check.
    const argumentsByPid = await readNativeProcessArguments(argumentCandidates.map(row => row.pid)).catch(() => new Map<number, string[]>());
    for (const row of argumentCandidates) row.argv = argumentsByPid.get(row.pid) ?? null;
  }
  return rows;
}

export type NativeProcessLister = () => NativeProcessRow[] | Promise<NativeProcessRow[]>;

/** One OS process, by pid and `ps` start time: a reused pid has another start time. */
export interface ClaudeLaunchedProcess { pid: number; startedAt: string }

/** A recorded Claude resume rotation (#1077): OpenRig launched `process` to resume `token`, and that
 *  process's first hook said the conversation continued as the stored token. argv may name `token`
 *  instead of the stored one only in that same process. */
export interface ClaudeResumeRotation { token: string; process: ClaudeLaunchedProcess }

/** #3484: whether a Codex chain's argv may name the rotation's earlier conversation: the deepest process (the one that
 *  takes input) is the process the rotation was recorded for and names it itself in readable arguments, and every other
 *  link that names a conversation names it too. A launcher naming it is not enough. */
function codexRotationApplies(identities: Array<string | null | undefined>, process: NativeProcessRow, rotation: ClaudeResumeRotation | null | undefined): boolean {
  const named = identities.filter((value) => typeof value === "string");
  return !!rotation && named.length > 0 && identities[0] === rotation.token && named.every((value) => value === rotation.token)
    && rotationProcess(process, rotation);
}

function rotationProcess(row: NativeProcessRow, rotation: ClaudeResumeRotation | null | undefined): boolean {
  return !!rotation && row.pid === rotation.process.pid && !!row.startedAt && row.startedAt === rotation.process.startedAt;
}

/** `afterScript`: found by the script-launch or symlink rule, not the exact-path match; its first proof must be pinned. */
export type NativeProcessObservation = { panePid: number; paneStartedAt?: string; process: NativeProcessRow; fingerprint: string; evidence?: NativeProcessEvidence; afterScript?: true };

/** Stable process identity and separately readable argument boundaries. The existing fingerprint
 * remains the complete snapshot for callers that require byte-for-byte observation equality. */
export type NativeProcessEvidence = { fingerprint: string; argv?: readonly (string | null)[] };
export function nativeProcessEvidence(observation: NativeProcessObservation): NativeProcessEvidence {
  return observation.evidence ?? { fingerprint: observation.fingerprint };
}

/** Missing arguments do not prove replacement. Retain every known boundary when pinning a launch,
 * so an unreadable later sample cannot erase evidence against a different readable one. */
export function mergeNativeProcessEvidence(first: NativeProcessEvidence, second: NativeProcessEvidence): NativeProcessEvidence | null {
  if (first.fingerprint !== second.fingerprint || first.argv?.some((value, i) =>
    value !== null && second.argv?.[i] != null && value !== second.argv[i])) return null;
  return { fingerprint: first.fingerprint,
    argv: first.argv?.map((value, i) => value ?? second.argv?.[i] ?? null) ?? second.argv };
}
export type CodexProcessObservation = NativeProcessObservation;

/** The process still running the frozen `#!` script: the kernel starts it as `<interpreter> [one shebang option] <script>
 *  args…`, so the script's path is its argv[1], or its argv[2] after a single option. */
function runsFrozenScript(row: NativeProcessRow, selectedExecutable: string): boolean {
  const [, first, second] = tokens(row.command);
  return first === selectedExecutable || (first?.startsWith("-") === true && second === selectedExecutable);
}

/** A process whose argv[0] is an absolute path named `claude` and whose OS executable path is exactly the frozen file. */
function runsFrozenFile(row: NativeProcessRow, selectedExecutable: string): boolean {
  const argv0 = firstToken(row.command);
  const path = row.executablePath;
  return !!path && path === selectedExecutable && path.startsWith("/") && !path.split("/").some(part => part === "." || part === "..")
    && argv0.startsWith("/") && executableName(argv0) === "claude";
}

function nativeProcessCandidates(rows: NativeProcessRow[], panePid: number, runtime: NativeRuntime, selectedExecutable?: string, scriptLaunch?: boolean, selectedScript?: string): NativeProcessObservation[] {
  const exact = candidatesMatching(rows, panePid, runtime, row => claudeProcess(row, selectedExecutable), selectedExecutable, selectedScript);
  if (exact.length > 0 || runtime !== "claude-code" || !selectedExecutable) return exact;
  // #2341: the native installer's `claude` is a symlink to `versions/<ver>`, and the launch froze its realpath. A Claude
  // spelling argv[0] through the link is that launch when the OS says it runs exactly the frozen file.
  const linked = candidatesMatching(rows, panePid, runtime, row => runsFrozenFile(row, selectedExecutable), selectedExecutable, selectedScript);
  if (linked.length > 0) return linked.map(candidate => ({ ...candidate, afterScript: true as const }));
  if (scriptLaunch !== true) return exact;
  const named = candidatesMatching(rows, panePid, runtime, claudeProcessAfterScript, selectedExecutable, selectedScript);
  if (named.length > 0) return named.map(candidate => ({ ...candidate, afterScript: true as const }));
  // #2341: a wrapper that starts Claude without `exec` keeps running the frozen script as the foreground parent, and
  // Claude can run under any name. That script's direct child naming a Claude conversation is the launched runtime;
  // the caller still requires the launch's own token, one candidate and a stable fingerprint.
  const byPid = new Map(rows.map(row => [row.pid, row]));
  return candidatesMatching(rows, panePid, runtime, row => {
    const parent = byPid.get(row.ppid);
    return !!parent && runsFrozenScript(parent, selectedExecutable) && claudeSessionToken(tokens(row.command).slice(1)) !== null;
  }, selectedExecutable, selectedScript).map(candidate => ({ ...candidate, afterScript: true as const }));
}

function candidatesMatching(rows: NativeProcessRow[], panePid: number, runtime: NativeRuntime, claudeRow: (row: NativeProcessRow) => boolean, selectedExecutable?: string, selectedScript?: string): NativeProcessObservation[] {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const root = byPid.get(panePid);
  if (root?.platform === "win32") {
    if (byPid.size !== rows.length || !root.startedAt) return [];
    // A partially readable process in this pane's tree may be another receiver.
    // Keep its observed PID/parent, and refuse uniqueness rather than drop it.
    const ended: Set<number>[] = [];
    for (const candidate of rows.filter(row => row.identityReadable === false)) {
      const seen = new Set<number>();
      let current: NativeProcessRow | undefined = candidate;
      let ordered = true;
      while (current && !seen.has(current.pid)) {
        if (current.pid === panePid) {
          // One with the runtime's own name, or no name, may have been the receiver below its launcher. One without a
          // start time can hide that a live process below it belongs to this pane.
          if (!candidate.ended || !candidate.executableName
            || windowsExecutableName(candidate.executableName) === (runtime === "claude-code" ? "claude" : "codex")
            || !Number.isFinite(Date.parse(candidate.startedAt ?? ""))) return [];
          // Windows reuses PIDs. An ended one is placed only in creation order: every parent up to the pane started
          // before its child, and nothing naming it as parent started before it. Otherwise the walk below can't place
          // a process that may be another receiver here.
          if (!ordered || rows.some(row => row.ppid === candidate.pid && Date.parse(candidate.startedAt!) > Date.parse(row.startedAt ?? ""))) return [];
          // The pane's own process counts too: the agent can be it.
          ended.push(seen.add(current.pid));
          break;
        }
        seen.add(current.pid);
        const parent = byPid.get(current.ppid);
        ordered &&= !(Date.parse(parent?.startedAt ?? "") > Date.parse(current.startedAt ?? ""));
        current = parent;
      }
    }
    // A unique native child rooted in this pane is the Windows occupancy proof.
    // Creation ordering rejects a recycled parent PID; no foreground PGID is invented.
    const matches: NativeProcessObservation[] = [];
    for (const row of rows) {
      const nativeNode = row.platform === "win32" && windowsExecutableName(row.executablePath ?? "") === "node";
      const declaredEntry = runtime === "claude-code" && !selectedExecutable && !selectedScript && nativeNode
        ? recognizedWindowsClaudeScript(parseWindowsCommandLine(row.command)[1] ?? "") : null;
      const selectedNode = runtime === "claude-code" && !!selectedExecutable && !!selectedScript;
      const expectedName = selectedNode || declaredEntry ? "node" : runtime === "claude-code" ? "claude" : "codex";
      if (row.platform !== "win32" || windowsExecutableName(row.executableName ?? "") !== expectedName
        || !row.executablePath || windowsExecutableName(row.executablePath) !== expectedName
        || (selectedExecutable && row.executablePath.replace(/\//g, "\\").toLowerCase() !== selectedExecutable.replace(/\//g, "\\").toLowerCase())
        || (parseWindowsCommandLine(row.command)[0] ?? "").replace(/\//g, "\\").toLowerCase() !== row.executablePath.replace(/\//g, "\\").toLowerCase()) continue;
      if (selectedNode && !sameNativeFile((parseWindowsCommandLine(row.command)[1] ?? "").replace(/\//g, "\\"), selectedScript!.replace(/\//g, "\\"))) continue;
      // A tool may start Codex's stdio app-server below the interactive Codex.
      // It is not a terminal receiver or an interactive launcher-chain link.
      if (runtime === "codex") {
        const args = codexProcessArgv(row)?.slice(1);
        if (args) {
          let index = 0;
          while (index < args.length && args[index] !== "--" && args[index]!.startsWith("-")) index = codexOptionEnd(args, index);
          if (args[index] === "app-server") continue;
        }
      }
      const chain: NativeProcessRow[] = [];
      const visited = new Set<number>();
      let current: NativeProcessRow | undefined = row;
      while (current?.platform === "win32" && current.startedAt && !visited.has(current.pid)) {
        visited.add(current.pid); chain.push(current);
        if (current.pid === panePid) { matches.push({ panePid, paneStartedAt: root.startedAt, process: row, fingerprint: JSON.stringify(chain) }); break; }
        const parent = byPid.get(current.ppid);
        if (!parent?.startedAt || Date.parse(parent.startedAt) > Date.parse(current.startedAt)) break;
        current = parent;
      }
    }
    // An ended process is out of the question only as a tool of the agent found: anything else may have been the receiver.
    if (ended.some(chain => !matches.some(match => chain.has(match.process.pid)))) return [];
    return matches;
  }
  if (byPid.size !== rows.length || !root?.startedAt || !root.tpgid || root.tpgid <= 0) return [];
  const matches: { process: NativeProcessRow; chain: NativeProcessRow[] }[] = [];
  const executable = runtime === "claude-code" ? "claude" : "codex";
  for (const row of rows) {
    const osExecutable = runtime === "claude-code" ? executableName(row.executableName ?? "") : row.executableName;
    if (row.pgid !== root.tpgid || row.tpgid !== root.tpgid) continue;
    // A zombie (an exited child nobody reaped) can't take input or run anything, and its argv is gone. Only a state read
    // as `Z` excludes it: an unread state is no evidence.
    if (row.state === "Z") continue;
    if (runtime === "claude-code" ? !claudeRow(row) : osExecutable !== executable) continue;
    // OS-named Codex with unreadable argv still competes for the foreground.
    // A readable argv[0] naming a different executable is positive contrary evidence.
    if (runtime === "codex" && validNativeArgv(row) && !codexProcessArgv(row)) return [];
    const chain: NativeProcessRow[] = [];
    const visited = new Set<number>();
    let current: NativeProcessRow | undefined = row;
    let belongsToPane = false;
    while (current && !visited.has(current.pid) && current.startedAt) {
      visited.add(current.pid);
      chain.push(current);
      if (current.pid === panePid) { matches.push({ process: row, chain }); belongsToPane = true; break; }
      current = byPid.get(current.ppid);
    }
    if (runtime === "codex" && !belongsToPane) return [];
  }
  return matches.map(({ process, chain }) => {
    const identity = chain.map(row =>
      [row.pid, row.ppid, row.startedAt, row.pgid, row.tpgid, row.executableName, row.command, row.executablePath]);
    return { panePid, paneStartedAt: chain.at(-1)?.startedAt, process,
      fingerprint: JSON.stringify(identity.map((row, i) => [...row, chain[i]!.argv])),
      ...(runtime === "claude-code" ? { evidence: { fingerprint: JSON.stringify(identity),
        argv: chain.map(row => validNativeArgv(row) ? JSON.stringify(row.argv) : null) } } : {}) };
  });
}

function selectNativeProcess(rows: NativeProcessRow[], panePid: number, expectedToken?: string | null, requireResume = false, runtime: NativeRuntime = "codex", selectedExecutable?: string, rotation?: ClaudeResumeRotation | null, scriptLaunch?: boolean, requireArgv = false, selectedScript?: string): NativeProcessObservation | null {
  const matches = nativeProcessCandidates(rows, panePid, runtime, selectedExecutable, scriptLaunch, selectedScript);
  // #1079: a Codex launcher that spawns Codex is one runtime on one chain.
  const chain = runtime === "codex" ? launcherChain(matches, rows) : matches;
  if (!chain || chain.length === 0 || (runtime !== "codex" && chain.length !== 1)) return null;
  const observation = chain[0]!;
  const { process } = observation;
  const argv = rowArgv(process);
  if (runtime === "claude-code") {
    if (!expectedToken) return null;
    const launched = claudeCommandSessionToken(process);
    if (launched !== expectedToken && !(launched === rotation?.token && rotationProcess(process, rotation))) return null;
  } else {
    // Every link that names a conversation must name the expected one, and
    // links naming different conversations stay refused. Exact resume proof
    // needs the deepest process's own argv: a launcher's token is never
    // inherited by a child that names nothing, which stays deliverable but unproved.
    const identities = chain.map((link) => codexProcessResumeToken(link.process));
    if (new Set(identities.filter((value) => typeof value === "string")).size > 1) return null;
    // Exact resume proof needs readable argv across the whole foreground chain:
    // an opaque launcher may name another conversation even when its child agrees.
    if ((requireResume || requireArgv) && chain.some((link) => !codexProcessArgv(link.process))) return null;
    // #3484: the recorded rotation stands in for the stored token only when the chain names that earlier conversation
    // and its deepest process is the one the rotation was recorded for.
    const expected = codexRotationApplies(identities, process, rotation) ? rotation!.token : expectedToken;
    if (requireResume && (!expected || identities[0] !== expected)) return null;
    if (expected !== undefined && identities.some((value) => value !== undefined
      && (!expected || value !== expected))) return null;
  }
  return observation;
}

/** Whether any process in the pane's subtree (the pane's own process included) has a Claude executable anywhere in its
 *  argv: the recognizer `findExactNativeResumeProcess` (via `commandUsesExpectedToken`) starts from. A Claude run as
 *  `node …/bin/claude`, or in the background, counts. */
export function subtreeNamesClaudeExecutable(rows: NativeProcessRow[], panePid: number): boolean {
  const byParent = new Map<number, NativeProcessRow[]>();
  for (const row of rows) byParent.set(row.ppid, [...(byParent.get(row.ppid) ?? []), row]);
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const queue = [panePid];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = byPid.get(pid);
    if (row && tokens(row.command).some((token) => claudeExecutable(token))) return true;
    for (const child of byParent.get(pid) ?? []) queue.push(child.pid);
  }
  return false;
}

/** Why `selectNativeProcess` rejects a snapshot, in the same order it checks. Used to word failed checks and distinguish positive contradictions from missing proof;
 *  a test pins `kind: "passes"` to `selectNativeProcess` returning a process, so the two cannot drift apart. */
export type NativeRejection =
  | { kind: "passes" }
  | { kind: "no_single_process" }
  | { kind: "no_recorded_conversation" }
  | { kind: "names_no_conversation" }
  | { kind: "not_a_resume" }
  | { kind: "other_conversation"; conversation: string }
  | { kind: "conflicting_conversations" }
  | { kind: "rotation_process_mismatch"; conversation: string };

/** #3044 delta review SR1: how many foreground processes of the pane the proof would take as the runtime (0, 1 or more),
 *  with the same rules as explainNativeRejection. */
export function nativeCandidateCount(rows: NativeProcessRow[], panePid: number, runtime: NativeRuntime, selectedExecutable?: string,
  scriptLaunch?: boolean): number {
  return nativeProcessCandidates(rows, panePid, runtime, selectedExecutable, scriptLaunch).length;
}

export function explainNativeRejection(rows: NativeProcessRow[], panePid: number, runtime: NativeRuntime,
  expectedToken: string | null | undefined, requireResume: boolean, rotation?: ClaudeResumeRotation | null, selectedExecutable?: string,
  scriptLaunch?: boolean): NativeRejection {
  const matches = nativeProcessCandidates(rows, panePid, runtime, selectedExecutable, scriptLaunch);
  const chain = runtime === "codex" ? launcherChain(matches, rows) : matches;
  if (!chain || chain.length === 0 || (runtime !== "codex" && chain.length !== 1)) return { kind: "no_single_process" };
  const { process } = chain[0]!;
  if (runtime === "claude-code") {
    if (!expectedToken) return { kind: "no_recorded_conversation" };
    const launched = claudeCommandSessionToken(process);
    if (launched === expectedToken) return { kind: "passes" };
    if (launched === null) return { kind: "names_no_conversation" };
    if (launched === rotation?.token) return rotationProcess(process, rotation) ? { kind: "passes" } : { kind: "rotation_process_mismatch", conversation: launched };
    return { kind: "other_conversation", conversation: launched };
  }
  const identities = chain.map((link) => codexProcessResumeToken(link.process));
  if (new Set(identities.filter((value) => typeof value === "string")).size > 1) return { kind: "conflicting_conversations" };
  const rotated = codexRotationApplies(identities, process, rotation);
  const expected = rotated ? rotation!.token : expectedToken;
  if (requireResume) {
    if (!expected) return { kind: "no_recorded_conversation" };
    if (chain.some((link) => !codexProcessArgv(link.process))) return { kind: "not_a_resume" };
    if (identities[0] === undefined) return { kind: "not_a_resume" };
    if (identities[0] === null) return { kind: "names_no_conversation" };
    if (identities[0] !== expected) {
      return rotation && identities[0] === rotation.token ? { kind: "rotation_process_mismatch", conversation: identities[0] }
        : { kind: "other_conversation", conversation: identities[0] };
    }
  }
  if (expected !== undefined) {
    const named = identities.find((value) => value !== undefined && (!expected || value !== expected));
    if (named === null) return { kind: "names_no_conversation" };
    if (typeof named === "string") {
      // #3484: the rotation names this conversation, but not for this process.
      if (rotation && named === rotation.token) return { kind: "rotation_process_mismatch", conversation: named };
      return { kind: "other_conversation", conversation: named };
    }
  }
  return { kind: "passes" };
}

/** Positive contrary evidence from the snapshot identity proof reads. Missing, unreadable or ambiguous
 * evidence is not a contradiction. Reuse the conversation selector and idle-shell proof, without another census. */
export function nativeProcessContradicts(rows: NativeProcessRow[], panePid: number, runtime: NativeRuntime,
  expectedToken?: string | null, rotation?: ClaudeResumeRotation | null, includeIdleShell = true): boolean {
  if (includeIdleShell && idleShellRoot(rows, panePid)) return true;
  // A shell label may wrap the other runtime. Use the same foreground selectors;
  // an opaque Codex argv or multiple candidates cannot prove that replacement.
  if (nativeProcessCandidates(rows, panePid, runtime).length === 0) {
    if (runtime === "codex") {
      if (nativeProcessCandidates(rows, panePid, "claude-code").length === 1) return true;
    } else if (selectNativeProcess(rows, panePid, undefined, false, "codex", undefined, undefined, undefined, true)) return true;
  }
  if (typeof expectedToken !== "string" || !expectedToken.trim()) return false;
  const rejected = explainNativeRejection(rows, panePid, runtime, expectedToken, false, rotation);
  return rejected.kind === "other_conversation" || rejected.kind === "conflicting_conversations"
    || rejected.kind === "rotation_process_mismatch";
}

/** Positive process replacement from an existing readable sample, even when its
 * conversation proof fails. Missing fields or a merely idle shell prove no change. */
export function nativeProcessIdentityChanged(previous: NativeProcessObservation, rows: NativeProcessRow[], panePid: number,
  runtime: NativeRuntime, selectedExecutable?: string, scriptLaunch?: boolean): boolean {
  if (panePid !== previous.panePid) return true;
  if (new Set(rows.map(row => row.pid)).size !== rows.length) return false;
  const root = rows.find(row => row.pid === panePid);
  if (previous.paneStartedAt && root?.startedAt && previous.paneStartedAt !== root.startedAt) return true;
  const prior = rows.find(row => row.pid === previous.process.pid);
  if (previous.process.startedAt && prior?.startedAt && previous.process.startedAt !== prior.startedAt) return true;
  // A still-present foreground process with unreadable proof may hide a parent
  // that the generic selector no longer recognises. Do not promote its child.
  if (prior && prior.state !== "Z" && (!root?.tpgid || prior.pgid === undefined || prior.pgid === root.tpgid)) return false;
  const candidates = runtime === "claude-code" ? nativeProcessCandidates(rows, panePid, runtime, selectedExecutable, scriptLaunch) : [];
  const current = runtime === "codex"
    ? selectNativeProcess(rows, panePid, undefined, false, "codex", undefined, undefined, undefined, true)
    : candidates.length === 1 ? candidates[0]! : null;
  return current !== null && current.process.pid !== previous.process.pid;
}

/** Which Windows pane labels a Claude check accepts besides `claude`. By default (resume): `node`, and a shell or tool
 *  label with Claude on the pane's console. "startup": `node` needs the console too. "exact": no shell or tool label. */
type ClaudeLabelRule = "startup" | "exact";

/** The Windows console proof of the Claude and Codex rules alike: the pane's console lists the selected process. A
 *  console that can't be read proves nothing. */
async function onPaneConsole(consoleProcesses: typeof readWindowsConsoleProcesses | undefined, panePid: number,
  selected: NativeProcessObservation): Promise<boolean> {
  return (await (consoleProcesses ?? readWindowsConsoleProcesses)(panePid))?.includes(selected.process.pid) ?? false;
}

async function observeNativePaneProcess(input: {
  target: string;
  labelRule?: ClaudeLabelRule;
  tmux: { getPanePid(target: string): Promise<number | null>; getPaneCommand?(target: string): Promise<string | null> };
  listProcesses?: NativeProcessLister;
  consoleProcesses?: typeof readWindowsConsoleProcesses;
  expectedToken?: string | null;
  requireResume?: boolean;
  /** Codex only: require exact argv on every chain link without requiring a resume (fresh launches remain eligible). */
  requireArgv?: boolean;
  /** Canonical executable frozen by the managed launch, never re-resolved at observation time. */
  selectedExecutable?: string;
  /** A frozen Windows Node entry, supplied together with its selected interpreter. */
  selectedScript?: string;
  /** Claude only: the frozen executable is a `#!` script, so a process whose OS executable path is named `claude` is
   *  recognised when no exact-path match exists, and that path is read from the OS (see `claudeProcessAfterScript`). */
  scriptLaunch?: boolean;
  /** The recorded rotation into `expectedToken` (`claudeResumeRotation`, `codexResumeRotation`). Its process
   *  may name the rotation's token instead of `expectedToken`. */
  rotation?: ClaudeResumeRotation | null;
}, runtime: NativeRuntime, select = (rows: NativeProcessRow[], pid: number) => selectNativeProcess(rows, pid, input.expectedToken,
  input.requireResume, runtime, input.selectedExecutable, input.rotation, input.scriptLaunch, input.requireArgv, input.selectedScript)): Promise<NativeProcessObservation | null> {
  try {
    const pid = await input.tmux.getPanePid(input.target);
    if (!pid) return null;
    const rows = await (input.listProcesses ?? (() => listNativeProcesses({ claudeLaunchPaths: input.scriptLaunch === true, frozenExecutable: input.selectedExecutable })))();
    const selected = select(rows, pid);
    if (rows.find(row => row.pid === pid)?.platform === "win32") {
      if (runtime === "claude-code") {
        const label = windowsClaudePaneLabel(await input.tmux.getPaneCommand?.(input.target));
        if (!label || !selected || (label === "child" && input.labelRule === "exact")) return null;
        if (label === "claude" || (label === "node" && input.labelRule !== "startup")) return selected;
        return await onPaneConsole(input.consoleProcesses, pid, selected) ? selected : null;
      }
      const foreground = windowsExecutableName(await input.tmux.getPaneCommand?.(input.target) ?? "");
      // The npm launcher can remain the psmux foreground while its native Codex
      // child owns the console. selectNativeProcess still proves the exact chain;
      // an arbitrary Node pane is not sufficient runtime identity.
      if (!["codex", "codex-code-mode-host", "node"].includes(foreground)) {
        // psmux may report an MCP descendant (node_repl, StudioMCP) instead
        // of the console receiver. Require kernel console membership as well
        // as the unique, exact Codex ancestry; never accept its name alone.
        if (runtime !== "codex" || !selected || !await onPaneConsole(input.consoleProcesses, pid, selected)) return null;
      }
    }
    return selected;
  } catch { return null; }
}

export async function observeCodexPaneProcess(input: Parameters<typeof observeNativePaneProcess>[0]): Promise<CodexProcessObservation | null> {
  return observeNativePaneProcess(input, "codex");
}

/** Windows: the Codex that reads a pane's console. It is the outermost link of the one Codex chain
 *  `observeCodexPaneProcess` selects, with no conversation proof: a Codex the reader runs as a tool is below it. */
export async function observeCodexConsoleReader(input: Pick<Parameters<typeof observeNativePaneProcess>[0],
  "target" | "tmux" | "listProcesses" | "consoleProcesses">): Promise<CodexProcessObservation | null> {
  return observeNativePaneProcess(input, "codex", (rows, pid) => {
    const chain = launcherChain(nativeProcessCandidates(rows, pid, "codex"), rows) ?? [];
    const byPid = new Map(rows.map(row => [row.pid, row]));
    const links = new Set(chain.map(link => link.process.pid));
    // The link with no other link above it, up to the pane. launcherChain's order also counts the processes above the
    // pane, so a pane's own Codex would sort below its tool.
    return chain.find(link => {
      const seen = new Set([link.process.pid]);
      for (let current = link.process; current.pid !== pid;) {
        const parent = byPid.get(current.ppid);
        if (!parent || seen.has(parent.pid)) return true;
        if (links.has(parent.pid)) return false;
        seen.add(parent.pid);
        current = parent;
      }
      return true;
    }) ?? null;
  });
}

/** A single foreground Codex chain that explicitly forks the requested parent.
 * The child's PID-owned native record must still supply its own identity. */
export async function observeCodexForkProcess(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
  parentToken: string;
}): Promise<CodexProcessObservation | null> {
  try {
    const pid = await input.tmux.getPanePid(input.target);
    if (!pid || !input.parentToken) return null;
    const rows = await (input.listProcesses ?? listNativeProcesses)();
    const chain = launcherChain(nativeProcessCandidates(rows, pid, "codex"), rows);
    if (!chain?.length) return null;
    // A fork is positive history proof. Every chain link must have exact argv,
    // including the selected child and any launcher that could name a conflict.
    const args: string[][] = [];
    for (const link of chain) {
      const argv = codexProcessArgv(link.process);
      if (!argv) return null;
      args.push(argv.slice(1));
    }
    const parents = args.map(argv => codexConversationToken(argv, "fork", true));
    if (!parents.includes(input.parentToken)
      || parents.some(parent => parent !== undefined && parent !== input.parentToken)
      || args.some(argv => codexConversationToken(argv, "resume", true) !== undefined)) return null;
    return chain[0]!;
  } catch { return null; }
}

export async function verifyCodexPaneProcess(input: Parameters<typeof observeCodexPaneProcess>[0]): Promise<CodexProcessObservation | null> {
  const first = await observeCodexPaneProcess(input);
  if (!first) return null;
  const second = await observeCodexPaneProcess(input);
  return second?.fingerprint === first.fingerprint ? second : null;
}

/** #1077 — the process OpenRig launched to resume `launchToken`, when it emitted a Claude hook:
 *  the pane's one foreground Claude, whose argv names that token, must be the hook process's parent
 *  or grandparent (Claude runs a hook through a shell, which may exec it), with no other Claude
 *  between. A `claude -p --resume` started from inside the seat inherits the launch environment,
 *  but its own hooks have that child as their nearest Claude. Null on anything unobserved. */
export async function claudeHookFromLaunchedProcess(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
  launchToken: string;
  hookPid: number;
}): Promise<ClaudeLaunchedProcess | null> {
  try {
    const panePid = await input.tmux.getPanePid(input.target);
    if (!panePid) return null;
    const rows = await (input.listProcesses ?? listNativeProcesses)();
    const launched = selectNativeProcess(rows, panePid, input.launchToken, false, "claude-code");
    if (!launched) return null;
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    let current = byPid.get(input.hookPid);
    if (!current) return null;
    for (let hop = 0; hop < 2; hop++) {
      current = byPid.get(current.ppid);
      if (!current) return null;
      if (current.pid === launched.process.pid) {
        return current.startedAt && current.startedAt === launched.process.startedAt
          ? { pid: current.pid, startedAt: current.startedAt } : null;
      }
      if (isClaudeRow(current)) return null;
    }
    return null;
  } catch { return null; }
}

/** #3484 — the Codex process that ran a SessionStart hook, when it is the one OpenRig can prove is the seat's: the
 *  pane's single foreground Codex chain, whose argv resumes the stored conversation (or, after an earlier
 *  rotation, the conversation that rotation names), with the hook's own process beneath its deepest process (a hook runs
 *  through a shell, which may exec it) and no other Codex between them. The daemon reads the process table itself;
 *  the hook only names its own pid. Returns that process and the earlier conversation its argv names, or null for
 *  anything unobserved, a fresh launch (argv names no conversation), a Codex started inside the seat, or another process. */
export async function codexHookFromResumedProcess(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
  storedToken: string;
  rotation?: ClaudeResumeRotation | null;
  hookPid: number;
}): Promise<{ process: ClaudeLaunchedProcess; token: string } | null> {
  try {
    const panePid = await input.tmux.getPanePid(input.target);
    if (!panePid) return null;
    const rows = await (input.listProcesses ?? listNativeProcesses)();
    const observation = selectNativeProcess(rows, panePid, input.storedToken, true, "codex", undefined, input.rotation);
    const launched = observation?.process;
    if (!launched?.startedAt) return null;
    const named = codexProcessResumeToken(launched);
    if (typeof named !== "string") return null;
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    let current = byPid.get(input.hookPid);
    if (!current) return null;
    for (let hop = 0; hop < 6; hop++) {
      current = byPid.get(current.ppid);
      if (!current) return null;
      if (current.pid === launched.pid) {
        return current.startedAt === launched.startedAt ? { process: { pid: current.pid, startedAt: current.startedAt }, token: named } : null;
      }
      if (current.executableName === "codex") return null;
    }
    return null;
  } catch { return null; }
}

/** #3766 — the nearest Claude above `pid` (a hook's or a bridge waiter's own process) in `rows`, by pid and start time:
 *  the first ancestor the #1077 rule above reads as Claude. The daemon reads the table itself; the hook only names its
 *  own pid. Null only when the read shows the whole chain, up to init, with no Claude in it: the hook's Claude has exited
 *  (whatever reaped the orphan, init or a subreaper). Undefined when the read can't say: the hook, or a parent its chain
 *  names, isn't in it, the chain is longer than the walk goes, or the Claude's start time wasn't read. */
export function nearestClaudeIn(rows: NativeProcessRow[], pid: number): ClaudeLaunchedProcess | null | undefined {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  let current = byPid.get(pid);
  if (!current) return undefined;
  for (let hop = 0; hop < 16; hop++) {
    if (current.ppid <= 1) return null;
    const parent = byPid.get(current.ppid);
    if (!parent) return undefined;
    current = parent;
    if (isClaudeRow(current)) {
      return current.startedAt ? { pid: current.pid, startedAt: current.startedAt } : undefined;
    }
  }
  return undefined;
}

/** Whether a process table row is a Claude: its command's executable is Claude's, or its executable name says claude. One
 *  rule for every walk that looks for the Claude above a hook. */
export function isClaudeRow(row: Pick<NativeProcessRow, "command" | "executableName">): boolean {
  return claudeExecutable(tokens(row.command)[0] ?? "") || /claude/i.test(row.executableName ?? "");
}

/** Whether a hook's process ran outside the seat's terminal: its parents, walked from the hook's own process, pass the
 *  Claude that ran it and then end at init without passing the seat's pane process. True only when all of that is read
 *  positively; false when the pane process is among them; null when it can't be told. A row the table holds under the
 *  hook's pid isn't proof it's the hook: a launch wrapper that starts Claude in its own PID namespace reports a pid that,
 *  on the host, names an unrelated process (often a kernel thread). So a chain with no Claude in it is unknown, as are a
 *  missing pid or parent and a walk that runs long. */
export function hookOutsidePane(rows: NativeProcessRow[], hookPid: number, panePid: number): boolean | null {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  let current = byPid.get(hookPid);
  if (!current) return null;
  let claude = false;
  for (let hop = 0; hop < 64; hop++) {
    if (current.pid === panePid) return false;
    claude ||= isClaudeRow(current);
    if (current.ppid <= 1) return claude ? true : null;
    const parent = byPid.get(current.ppid);
    if (!parent) return null;
    current = parent;
  }
  return null;
}

/** #1077 — the launch path's own record of the process it started to resume `token`: the pane's one
 *  foreground Claude naming that token, stable across two samples, observed right after the launch
 *  succeeded. A rotation counts only for this process. Null when it cannot be observed. */
export async function observeClaudeResumeLaunch(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
  consoleProcesses?: typeof readWindowsConsoleProcesses;
  token: string;
}): Promise<ClaudeLaunchedProcess | null> {
  const native = await verifyClaudePaneProcess({ target: input.target, tmux: input.tmux, listProcesses: input.listProcesses,
    consoleProcesses: input.consoleProcesses, expectedToken: input.token });
  return native?.process.startedAt ? { pid: native.process.pid, startedAt: native.process.startedAt } : null;
}

/** A Windows console query can take 15 s to time out. The reader this returns asks no more after one slow failure (5 s or
 *  more): the console then reads as unavailable. One per check, so the next check asks again. */
export function latchingConsoleReader(): typeof readWindowsConsoleProcesses {
  let timedOut = false;
  return async (pid) => {
    if (timedOut) return null;
    const started = Date.now();
    const members = await readWindowsConsoleProcesses(pid).catch(() => null);
    timedOut = members === null && Date.now() - started >= 5_000;
    return members;
  };
}

export async function observeClaudePaneProcess(input: Parameters<typeof observeNativePaneProcess>[0]): Promise<NativeProcessObservation | null> {
  return observeNativePaneProcess(input, "claude-code");
}

export async function verifyClaudePaneProcess(input: Parameters<typeof observeNativePaneProcess>[0]): Promise<NativeProcessObservation | null> {
  const first = await observeClaudePaneProcess(input);
  if (!first) return null;
  const second = await observeClaudePaneProcess(input);
  const evidence = second && mergeNativeProcessEvidence(nativeProcessEvidence(first), nativeProcessEvidence(second));
  // A later bracket (handover recovery) must retain arguments read before a missing second sample.
  return second && evidence ? (second.evidence ? { ...second, evidence } : second) : null;
}

/** One foreground-runtime observation, without a conversation identity claim.
 * Sweep callers must compare two independent samples before using this as proof. */
export async function observeClaudePaneRuntime(input: Omit<Parameters<typeof observeNativePaneProcess>[0], "expectedToken" | "requireResume">): Promise<NativeProcessObservation | null> {
  try {
    const pid = await input.tmux.getPanePid(input.target);
    if (!pid) return null;
    const rows = await (input.listProcesses ?? (() => listNativeProcesses({ claudeLaunchPaths: input.scriptLaunch === true, frozenExecutable: input.selectedExecutable })))();
    const candidates = nativeProcessCandidates(rows, pid, "claude-code", input.selectedExecutable, input.scriptLaunch, input.selectedScript);
    return candidates.length === 1 ? candidates[0]! : null;
  } catch { return null; }
}

/** Stable runtime occupancy only; never a substitute for exact resume proof. */
export async function verifyClaudePaneRuntime(input: Parameters<typeof observeClaudePaneRuntime>[0]): Promise<NativeProcessObservation | null> {
  const first = await observeClaudePaneRuntime(input);
  if (!first) return null;
  const second = await observeClaudePaneRuntime(input);
  return second && mergeNativeProcessEvidence(nativeProcessEvidence(first), nativeProcessEvidence(second)) ? second : null;
}

/** The pane's two observations each found one Claude process, but not the same one: it was replaced while it was read.
 *  Unlike an unreadable start time, this is evidence that a status line written before the read can't be the current
 *  process's. */
export class ClaudeProcessReplacedError extends Error {
  constructor() {
    super("the pane's Claude process was replaced between its two observations");
    this.name = "ClaudeProcessReplacedError";
  }
}

/** The `ps` start time (lstart, local time) of the one stable Claude foreground
 * process. This makes no claim about its conversation token. Null when it can't be read; rejects with
 * ClaudeProcessReplacedError when the two observations found two different Claude processes. */
export async function observeClaudePaneStartedAt(input: Parameters<typeof observeClaudePaneRuntime>[0]): Promise<string | null> {
  const first = await observeClaudePaneRuntime(input);
  if (!first) return null;
  const second = await observeClaudePaneRuntime(input);
  if (!second) return null;
  if (nativeProcessEvidence(first).fingerprint !== nativeProcessEvidence(second).fingerprint) throw new ClaudeProcessReplacedError();
  return mergeNativeProcessEvidence(nativeProcessEvidence(first), nativeProcessEvidence(second)) ? second.process.startedAt ?? null : null;
}

/** A launcher shim that spawns (rather than execs) Claude or Codex leaves several
 * same-runtime processes on one parent chain. That chain is one runtime: the deepest process
 * receives input, and a shim's argv may carry the identity its child lacks.
 * Returns the chain deepest-first, or null when candidates sit on separate
 * branches, which stays ambiguous. */
function launcherChain(candidates: NativeProcessObservation[], rows: NativeProcessRow[]): NativeProcessObservation[] | null {
  if (candidates.length <= 1) return candidates;
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const ancestors = (observation: NativeProcessObservation): Set<number> => {
    const seen = new Set<number>();
    let current = byPid.get(observation.process.ppid);
    while (current && !seen.has(current.pid)) {
      seen.add(current.pid);
      if (current.pid === observation.panePid) break;
      current = byPid.get(current.ppid);
    }
    return seen;
  };
  const deepest = candidates.find((candidate) => {
    const above = ancestors(candidate);
    return candidates.every((other) => other === candidate || above.has(other.process.pid));
  });
  if (!deepest) return null;
  // On one chain every link has a distinct depth; order them all by it, so an
  // ancestor's identity is never read ahead of a deeper link's.
  const depth = new Map(candidates.map((candidate) => [candidate, ancestors(candidate).size]));
  return [...candidates].sort((a, b) => depth.get(b)! - depth.get(a)!);
}

/** Walk out from the verified receiver so a nested Codex cannot hide work under the outer runtime.
 * Only known launchers may intervene between it and the pane shell. Count their other branches too. */
export function retiringRuntimeChain(rows: NativeProcessRow[], observation: NativeProcessObservation, runtime: NativeRuntime,
  isLauncher: (row: NativeProcessRow) => boolean): NativeProcessRow[] | null {
  const { panePid, process } = observation;
  const chain = runtime === "codex" ? launcherChain(nativeProcessCandidates(rows, panePid, runtime), rows) : [observation];
  if (chain?.[0]?.process.pid !== process.pid) return null;
  const outer = chain.at(-1)?.process;
  if (!outer?.startedAt) return null;
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const launch = [outer];
  let top = outer;
  while (top.pid !== panePid) {
    const parent = byPid.get(top.ppid);
    if (!parent || launch.includes(parent)) return null;
    if (parent.pid === panePid && isShellForeground(executableName(parent.executableName ?? ""))
      && isShellForeground(executableName(firstToken(parent.command).replace(/^-/, "")))) break;
    if (!isLauncher(parent)) return null;
    launch.push(parent);
    top = parent;
  }
  return launch;
}

/** The pane's own shell when it owns the foreground with nothing else in its group, else null. A wrapper's label is
 * not an idle shell: positive shell proof requires the pane shell itself to own the foreground, with no receiving
 * child. A background child/helper in another group does not receive terminal input. Any runtime. */
function idleShellRoot(rows: NativeProcessRow[], pid: number): NativeProcessRow | null {
  const root = rows.find(row => row.pid === pid);
  return new Set(rows.map(row => row.pid)).size === rows.length && root?.startedAt
    && root.pgid === pid && root.tpgid === pid
    && isShellForeground(executableName(root.executableName ?? ""))
    && isShellForeground(executableName(tokens(root.command)[0]?.replace(/^-/, "") ?? ""))
    && !rows.some(row => row.pid !== pid && row.pgid === root.tpgid) ? root : null;
}

/** An idle shell's identity, for comparing two samples: the row without its run state, which changes as the shell
 *  wakes and sleeps (S, R) while it stays the same process. */
function shellFingerprint(root: NativeProcessRow): string {
  const { state: _state, ...identity } = root;
  return JSON.stringify(identity);
}
/** Windows has no foreground process groups. Require a bare interactive shell
 * and a kernel console census with no other receiver, including orphan children. */
async function observedIdleShellRoot(rows: NativeProcessRow[], pid: number,
  consoleProcesses = readWindowsConsoleProcesses): Promise<NativeProcessRow | null> {
  let root = rows.find(row => row.pid === pid);
  if (root?.platform !== "win32") return idleShellRoot(rows, pid);
  if (new Set(rows.map(row => row.pid)).size !== rows.length || !root.startedAt || !root.executablePath) return null;
  const allowed = [pid];
  const scopedShell = windowsScopedShellPid(rows, pid);
  if(scopedShell===null)return null;
  if (scopedShell !== null && scopedShell !== pid) {
    root = rows.find(row => row.pid === scopedShell);
    if (!root?.startedAt || !root.executablePath) return null;
    allowed.push(scopedShell);
  }
  const argv = rowArgv(root);
  const name = executableName(root.executablePath);
  if (name !== executableName(root.executableName ?? "") || name !== executableName(argv[0] ?? "")) return null;
  if (name === "powershell" || name === "pwsh") {
    if (!argv.slice(1).every(arg => /^-(?:NoLogo|NoProfile|NoExit|Sta|Mta)$/i.test(arg))) return null;
  } else if (name === "cmd") {
    if (!argv.slice(1).every(arg => /^\/(?:[dqak]|[vef]:(?:on|off))$/i.test(arg))) return null;
  } else if (["bash","sh","dash","zsh","ksh"].includes(name)) {
    if (!argv.slice(1).every(arg => /^(?:--noprofile|--norc|--login|-[ilf]+)$/.test(arg))) return null;
  } else return null;
  const members = await consoleProcesses(pid);
  return members?.length === allowed.length && new Set(members).size === members.length
    && allowed.every(member => members.includes(member)) ? root : null;
}

/** Whether the bound pane is a stable idle shell: in two samples the pane's own shell owns the foreground with
 * nothing else in its group, and it is the same shell both times. A missing, failed or changing listing is not idle:
 * a launch script still starting the runtime holds the foreground the same way a shell label would suggest. */
export async function verifyPaneIdleShell(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
  consoleProcesses?: typeof readWindowsConsoleProcesses;
}): Promise<boolean> {
  const sample = async (): Promise<string | null> => {
    try {
      const pid = await input.tmux.getPanePid(input.target);
      if (!pid) return null;
      const rows = await (input.listProcesses ?? (() => runAsyncSite("codex.runtime.list_processes", readProcessTable)))();
      const root = await observedIdleShellRoot(rows, pid, input.consoleProcesses);
      return root ? shellFingerprint(root) : null;
    } catch { return null; }
  };
  const first = await sample();
  return first !== null && await sample() === first;
}

/** Whether the agent in the pane has exited to its shell, on positive evidence only: tmux names a shell as the pane's
 *  foreground command, and `verifyPaneIdleShell` then finds the pane's own shell holding the foreground with nothing
 *  else. Text typed there goes to the shell, which runs it as commands. False when either reading fails or anything
 *  else is in front (an agent, or a shell running a job), so a caller's own rule decides those. tmux's reading comes
 *  first, so a pane showing its agent costs no process listing. */
export async function verifyAgentExitedToShell(input: {
  target: string;
  tmux: { getPaneCommand(target: string): Promise<string | null>; getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
}): Promise<boolean> {
  let command: string | null;
  try { command = await input.tmux.getPaneCommand(input.target); } catch { return false; }
  if (!command || !isShellForeground(command.trim())) return false;
  return verifyPaneIdleShell(input);
}

/** Whether the bound pane holds nothing but its idle shell: `verifyPaneIdleShell`'s two matching samples, and in each
 *  the shell has no child process at all. A harness or any other job started from it, suspended or in the background in
 *  another process group, is a child, so it isn't empty. For ending a pane without --stop; delivery keeps the
 *  foreground rule above. A missing or failed listing isn't empty. Each sample reads the table anew, after its pane
 *  read: another observer's shared read still in flight may predate a job started since. A process hidden from this user
 *  (Linux hidepid) could be the shell's child, so a census with any hidden pid isn't empty either, nor is a shell whose
 *  own children list (Linux, where the kernel keeps one) names any process. */
export async function verifyPaneEmptyShell(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
  consoleProcesses?: typeof readWindowsConsoleProcesses;
  /** The first sample as a caller's batch already read it (its pane pid and process listing), so a pane that isn't an
   *  empty shell costs no read of its own. The second sample is always read anew. */
  first?: { pid: number; rows: readonly NativeProcessRow[] | (() => readonly NativeProcessRow[] | Promise<readonly NativeProcessRow[]>) };
}): Promise<boolean> {
  const fingerprint = async (pid: number, rows: readonly NativeProcessRow[]): Promise<string | null> => {
    const root = await observedIdleShellRoot(rows as NativeProcessRow[], pid, input.consoleProcesses);
    return root && !rows.some(row => row.ppid === root.pid) ? shellFingerprint(root) : null;
  };
  const sample = async (): Promise<string | null> => {
    try {
      const pid = await input.tmux.getPanePid(input.target);
      if (!pid) return null;
      const rows = input.listProcesses ? await input.listProcesses()
        : await runAsyncSite("codex.runtime.list_processes", async () => {
          const census = await readProcessTableCensusNow();
          // A hidden stat can't show its parent; even an unrelated one leaves the shell's children unknown.
          if (census.permissionHiddenPids.length > 0) throw new Error("some processes are hidden from this user");
          // hidepid=2 leaves another user's process out of the census altogether; the shell's own list still names it.
          const children = await readProcessChildrenNow(pid);
          if (children && children.length > 0) throw new Error("the shell has a child process");
          return census.rows;
        });
      return await fingerprint(pid, rows);
    } catch { return null; }
  };
  const given = input.first;
  const first = given ? await Promise.resolve(typeof given.rows === "function" ? given.rows() : given.rows)
    .then((rows) => fingerprint(given.pid, rows)).catch(() => null) : await sample();
  return first !== null && await sample() === first;
}

export interface ClaudeDeliveryObservation {
  state: "verified" | "unknown" | "idle_shell" | "conflict";
  detail: string;
}

/** Ordinary delivery's uncertainty policy is separate from readiness/identity proof.
 *  `unknownKeepsIdle` (default true, for delivery): one unavailable sample can't erase a positive idle-shell refusal,
 *  because declining to type into an idle shell is safe. Launch passes false: there idle means "tell the person to
 *  restart", so it needs both samples idle with the same fingerprint, and a foreground starting between them reads
 *  unknown. */
export async function observeClaudeDelivery(
  input: Parameters<typeof observeNativePaneProcess>[0],
  opts: { unknownKeepsIdle?: boolean; consoleProcesses?: typeof readWindowsConsoleProcesses } = {},
): Promise<ClaudeDeliveryObservation> {
  const unknown = { state: "unknown" as const, detail: "Claude runtime identity could not be established" };
  const sample = async (): Promise<ClaudeDeliveryObservation & { evidence?: NativeProcessEvidence }> => {
    try {
      const pid = await input.tmux.getPanePid(input.target);
      if (!pid) return unknown;
      const rows = await (input.listProcesses ?? listNativeProcesses)();
      const candidates = nativeProcessCandidates(rows, pid, "claude-code", input.selectedExecutable, undefined, input.selectedScript);
      const chain = launcherChain(candidates, rows);
      if (!chain) return { state: "conflict", detail: "Multiple Claude processes occupy the bound foreground" };
      const native = chain[0];
      if (native) {
        const evidence = nativeProcessEvidence(native);
        const identities = chain.map((link) => claudeSessionIdentity(claudeProcessArgs(link.process), claudeExactArgv(link.process) !== null));
        const named = new Set(identities.filter((value): value is string => typeof value === "string"));
        if (named.size > 1) {
          // A Claude can start a fork of its own conversation, and ancestry in one foreground group doesn't show which
          // of them receives input. When only a --fork-session link names the second conversation, keep the warn-and-send
          // that held before forks were read, without verifying either.
          const unforked = new Set(identities.filter((value, index): value is string =>
            typeof value === "string" && !claudeArgvIds(claudeProcessArgs(chain[index]!.process), claudeExactArgv(chain[index]!.process) !== null)?.fork));
          if (unforked.size <= 1) return { state: "unknown", detail: "A Claude process and a fork of a conversation share the bound foreground; current conversation is unverified", evidence };
          return { state: "conflict", detail: "Claude processes in the bound foreground name different conversations", evidence };
        }
        if (!input.expectedToken) return { ...unknown, evidence };
        // argv records launch identity, not the current conversation: /clear can
        // rotate the hook-persisted token without replacing this process. A sole
        // launch-token mismatch cannot distinguish that from stale resume metadata.
        // Do not promote either source over the other; ordinary delivery warns on
        // uncertainty. Live lineage/binding conflicts and strict resume proof stay
        // separate. A shim's token is never inherited by an opaque child.
        // The one exception is a launch token the runtime itself reported resuming
        // into the stored one, named by the process that reported it (rotation).
        const launchedAs = (index: number) => identities[index] === input.expectedToken
          || (identities[index] === input.rotation?.token && rotationProcess(chain[index]!.process, input.rotation));
        if (named.size === 1 && !chain.some((_link, index) => launchedAs(index))) {
          return { state: "unknown", detail: "Claude launch identity differs from the stored conversation; current conversation is unverified", evidence };
        }
        return launchedAs(0)
          ? { state: "verified", detail: "Expected Claude conversation in the bound foreground", evidence }
          : { ...unknown, evidence };
      }
      // Main's rule here: only a single Codex process is a conflicting runtime.
      // A Codex launcher chain in a Claude seat keeps warn-and-send (#1088 review).
      const other = nativeProcessCandidates(rows, pid, "codex").length === 1 ? selectNativeProcess(rows, pid) : null;
      if (other) return { state: "conflict", detail: "A different native runtime occupies the bound foreground", evidence: nativeProcessEvidence(other) };
      const root = await observedIdleShellRoot(rows, pid, opts.consoleProcesses);
      if (root) {
        return { state: "idle_shell", detail: "The bound foreground is an idle shell with no receiving child", evidence: { fingerprint: shellFingerprint(root) } };
      }
      return unknown;
    } catch { return unknown; }
  };
  const first = await sample();
  const second = await sample();
  if (first.state === "conflict") return first;
  if (second.state === "conflict") return second;
  // An unavailable sample cannot erase a positive idle-shell refusal (delivery only; see unknownKeepsIdle).
  if (opts.unknownKeepsIdle !== false) {
    if (first.state === "idle_shell" && second.state === "unknown") return first;
    if (second.state === "idle_shell" && first.state === "unknown") return second;
  }
  const same = first.evidence && second.evidence && mergeNativeProcessEvidence(first.evidence, second.evidence);
  if (first.evidence && second.evidence && !same) {
    return { state: "conflict", detail: "The observed foreground process changed during delivery verification" };
  }
  return first.state === second.state && same ? second : unknown;
}
