// OpenRig's collector and activity relay live in instance state; their `statusLine` and hooks live in the seat's
// `.claude/settings.local.json`. Legacy cwd collectors remain owned for migration and cleanup. Ownership is the exact
// generated Node-command shape. The adapter's install and reconcile and rig down's cleanup (#875) share these matchers, so what
// down takes back is exactly what a launch would recognise as its own.

import fs from "node:fs";
import nodePath from "node:path";
import { CLAUDE_ACTIVITY_RELAY_RELATIVE_PATH, managedClaudeNodeCommand, parseManagedClaudeNodeCommand, renderManagedClaudeNodeCommand } from "./claude-activity-hooks.js";
import { CONTEXT_COLLECTOR_RELATIVE_PATH, contextUsageDirectory, providerUsageDirectory } from "./telemetry-state-paths.js";
import { storedStatuslineThrottle, throttledCollectorCommand } from "./claude-statusline-throttle.js";

// OpenRig-owned relay path suffix. Ownership is the generated Node command whose single
// argument ends with this path — a changed prefix still matches (replace, not duplicate); a
// user command that merely contains the path (echo, or node with extra args) does NOT.
const LEGACY_OWNED_RELAY_SUFFIX = "/.openrig/hooks/scripts/activity-relay.cjs";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hookCommand(hook: unknown): string | undefined {
  return isPlainObject(hook) && typeof hook["command"] === "string" ? (hook["command"] as string) : undefined;
}

// OpenRig-owned collectors use canonical POSIX-quoted paths. Recognise older unquoted
// three/four-token commands too, but preserve commands composed with shell operators or
// extra arguments. Old unquoted paths containing spaces cannot be identified unambiguously.
const OWNED_COLLECTOR_SUFFIXES = [
  nodePath.sep + nodePath.normalize(CONTEXT_COLLECTOR_RELATIVE_PATH),
  nodePath.sep + nodePath.join(".openrig", "context-collector.cjs"),
];

function isCollectorPath(script: string): boolean {
  const path = process.platform === "win32" ? script.replaceAll("/", nodePath.sep) : script;
  return OWNED_COLLECTOR_SUFFIXES.some(suffix => path.endsWith(suffix));
}

export function isOwnedCollectorCommand(cmd: string): boolean {
  if (/[\r\n]/.test(cmd)) return false;
  const parsed = parseManagedClaudeNodeCommand(cmd);
  if (parsed && (parsed.args.length === 2 || parsed.args.length === 3)) {
    return isCollectorPath(parsed.args[0]!);
  }
  return restrictedUnquotedCollectorScript(cmd) !== null;
}

function restrictedUnquotedCollectorScript(cmd: string): string | null {
  if (/[\r\n]/.test(cmd)) return null;
  const tokens = cmd.trim().split(/\s+/);
  if ((tokens.length !== 3 && tokens.length !== 4) || tokens[0] !== "node") return null;
  if (tokens.some((token) => /[;&|<>`$()'"\\]/.test(token))) return null;
  return isCollectorPath(tokens[1]!) ? tokens[1]! : null;
}

/** Without a repointed owned command as evidence, teardown only takes back this release's collector bytes. */
export function isShippedCollectorBytes(bytes: Buffer, shipped: Buffer): boolean {
  return bytes.equals(shipped);
}

/** Locate a pipeline separator without mistaking POSIX-quoted paths (including shellQuote's escaped apostrophes)
 *  or a backslash-escaped pipe for shell syntax. */
function lastUnquotedPipe(command: string): number {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let last = -1;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (escaped) { escaped = false; continue; }
    if (char === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "|" && command[i + 1] === " ") last = i;
  }
  return last;
}

/** Unwrap only the exact native command generated for this seat and interval. */
function nativeThrottle(command: string): { plain: string; session: string } | null {
  const native = parseManagedClaudeNodeCommand(command);
  if (!native || native.args.length !== 6 || native.args[3] !== "--throttle") return null;
  const seconds = storedStatuslineThrottle(Number(native.args[5]));
  const session = native.args[4]!;
  const plain = managedClaudeNodeCommand(native.executable, ...native.args.slice(0, 3));
  return seconds !== null && command === throttledCollectorCommand({ collectorCommand: plain, contextDir: native.args[1]!, sessionName: session, seconds })
    ? { plain, session } : null;
}

/** Recognise the previous launch-local collector even after its installation or Node interpreter has moved.
 * The shipped asset had exactly the two instance output directories. A user's pipeline, including one that
 * ends in that asset, is theirs unless the whole string is the wrapper OpenRig generated for this seat. */
export function isLaunchCollectorCommand(command: string, session: string, current: string | undefined): boolean {
  const throttle = nativeThrottle(command);
  if (throttle) return throttle.session === session && isLaunchCollectorCommand(throttle.plain, session, current);
  if (isOwnedCollectorCommand(command)) return true;
  const pipe = lastUnquotedPipe(command);
  const tail = pipe < 0 ? command : command.slice(pipe + 2);
  const parsed = parseManagedClaudeNodeCommand(tail);
  if (!parsed) return false;
  const [script, contextDir, providerDir] = parsed.args;
  if (!script || !contextDir) return false;
  if (tail !== current && !isOwnedCollectorCommand(tail)) {
    const home = nodePath.dirname(nodePath.dirname(contextDir));
    if (!nodePath.isAbsolute(script) || !(process.platform === "win32" ? script.replaceAll("\\", "/") : script).endsWith("/daemon/assets/claude-statusline-context.cjs")
      || !nodePath.isAbsolute(contextDir) || parsed.args.length !== 3 || nodePath.normalize(contextDir) !== contextUsageDirectory(home)
      || (!providerDir || nodePath.normalize(providerDir) !== providerUsageDirectory(home))) return false;
    const generated = tail.startsWith("exec ") ? renderManagedClaudeNodeCommand("linux", parsed.executable, ...parsed.args)
      : managedClaudeNodeCommand(parsed.executable, ...parsed.args);
    // A nonstandard process.execPath caused the older writer to fall back to an unquoted PATH lookup of node.
    if (tail !== generated && !(parsed.executable === "node" && tail === generated.replace(/^exec 'node' /, "exec node "))) return false;
  }
  if (pipe < 0) return true;
  const seconds = storedStatuslineThrottle(Number(/ -lt (\d+) \]; then exit 0; fi;;/.exec(command)?.[1]));
  return seconds !== null && command === throttledCollectorCommand({ collectorCommand: tail, contextDir, sessionName: session, seconds });
}

/** The collector script a status line command runs, for OpenRig's own plain or throttled commands; null otherwise.
 *  A throttled command is a shell one-liner whose last pipe runs the collector, so its tail is parsed, not the whole
 *  line. A user command that merely contains the path is not an owned command and returns null. */
export function collectorCommandScriptPath(command: string): string | null {
  command = nativeThrottle(command)?.plain ?? command;
  const parsed = parseManagedClaudeNodeCommand(command);
  if (parsed && (parsed.args.length === 2 || parsed.args.length === 3)
    && isCollectorPath(parsed.args[0]!)) return parsed.args[0]!;
  const unquoted = restrictedUnquotedCollectorScript(command);
  if (unquoted) return unquoted;
  const pipe = lastUnquotedPipe(command);
  if (pipe < 0) return null;
  const tail = parseManagedClaudeNodeCommand(command.slice(pipe + 2).trim());
  if (tail && (tail.args.length === 2 || tail.args.length === 3)
    && isCollectorPath(tail.args[0]!)) return tail.args[0]!;
  return null;
}

/** The managed throttle wrapper throttledCollectorCommand builds: a shell one-liner that checks a sidecar stamp
 *  (`f=<sidecar base>`, `p=$(cat)`, `o=1; s=; u=`, `"$f.throttle"`) and pipes the input to the collector. A user's
 *  own pipeline that merely ends in the collector (for example `printf '{}' | node …/context-collector.cjs`) has
 *  none of this preamble, so it stays rejected: only OpenRig's own throttle form counts as a repointed command. */
export function isManagedThrottledCollectorCommand(command: string): boolean {
  const native = nativeThrottle(command);
  if (native) return isOwnedCollectorCommand(native.plain);
  if (!command.startsWith("f=") || !command.includes("p=$(cat)") || !command.includes("o=1; s=; u=")
    || !command.includes('"$f.throttle"')) return false;
  return collectorCommandScriptPath(command) !== null;
}

/** After repointing an owned command, take back the legacy cwd file it named, regardless of its bytes.
 *  User wrappers, other folders' collectors, symlinks and targets another seat shares are left alone. Cleanup is
 *  best-effort and never recursive. `isShared` has the same file-identity contract as cleanupOwnedClaudeCwd. */
export function removeRepointedLegacyCollector(cwd: string, command: unknown,
  isShared: (path: string) => boolean = () => false): void {
  if (typeof command !== "string"
    || (!isOwnedCollectorCommand(command) && !isManagedThrottledCollectorCommand(command))) return;
  const script = collectorCommandScriptPath(command);
  const legacy = nodePath.resolve(cwd, ".openrig", "context-collector.cjs");
  if (!script || nodePath.resolve(cwd, script) !== legacy) return;
  try {
    // A linked .openrig can serve other seats whose settings still name this collector.
    if (fs.lstatSync(nodePath.dirname(legacy)).isSymbolicLink()) return;
    const stat = fs.lstatSync(legacy);
    if (!stat.isFile() || stat.isSymbolicLink()) return;
    if (isShared(legacy)) return;
    fs.unlinkSync(legacy);
    removeIfEmpty(nodePath.dirname(legacy), isShared);
  } catch {
    // Missing or inaccessible: leave it without failing provisioning.
  }
}

export function isOwnedRelayCommand(cmd: string | undefined): boolean {
  if (!cmd) return false;
  const parsed = parseManagedClaudeNodeCommand(cmd);
  if (!parsed || parsed.args.length !== 1) return false;
  const relay = process.platform === "win32" ? parsed.args[0]!.replaceAll("\\", "/") : parsed.args[0]!;
  return relay.endsWith("/plugins/openrig-core/hooks/scripts/activity-relay.cjs")
    || relay.endsWith(LEGACY_OWNED_RELAY_SUFFIX)
    || relay.endsWith(`/${CLAUDE_ACTIVITY_RELAY_RELATIVE_PATH}`);
}

/** Strip OpenRig-owned relay entries (EXACT node-command shape) from all events, hook by hook: a group keeps its other
 *  hooks and fields, and an emptied group or event is pruned. User-authored hooks are untouched. Returns whether an
 *  owned entry was removed. */
export function stripOwnedRelayHooks(hooks: Record<string, unknown>): boolean {
  let changed = false;
  for (const event of Object.keys(hooks)) {
    const groups = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : null;
    if (!groups) continue;
    const keptGroups: unknown[] = [];
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group["hooks"])) { keptGroups.push(group); continue; }
      const groupHooks = group["hooks"] as unknown[];
      const keptHooks = groupHooks.filter((h) => !isOwnedRelayCommand(hookCommand(h)));
      if (keptHooks.length !== groupHooks.length) changed = true;
      if (keptHooks.length === 0) continue; // prune emptied group
      keptGroups.push({ ...group, hooks: keptHooks });
    }
    if (keptGroups.length === 0) delete hooks[event]; // prune emptied event
    else hooks[event] = keptGroups;
  }
  return changed;
}

/** Take OpenRig's own entries out of parsed Claude settings: its relay hooks, and the `type` and `command` its collector
 *  install wrote into `statusLine`. The person's other `statusLine` fields and every other setting stay. Returns
 *  whether anything changed. */
export function removeOwnedClaudeSettings(settings: Record<string, unknown>): boolean {
  let changed = false;
  const hooks = settings["hooks"];
  if (isPlainObject(hooks) && stripOwnedRelayHooks(hooks)) {
    changed = true;
    if (Object.keys(hooks).length === 0) delete settings["hooks"];
  }
  const statusLine = settings["statusLine"];
  if (isPlainObject(statusLine) && typeof statusLine["command"] === "string" && isOwnedCollectorCommand(statusLine["command"])) {
    const rest = { ...statusLine };
    delete rest["command"];
    if (rest["type"] === "command") delete rest["type"];
    if (Object.keys(rest).length > 0) settings["statusLine"] = rest;
    else delete settings["statusLine"];
    changed = true;
  }
  return changed;
}

function removeIfEmpty(dir: string, isShared: (path: string) => boolean): void {
  try {
    if (!isShared(dir) && fs.lstatSync(dir).isDirectory() && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    // Missing, or not ours to judge: leave it.
  }
}

const SHARED = "another seat's directory still uses it through a link, so it was kept";

/** rig down (#875), for a cwd no Claude seat still uses: take back what OpenRig added there for Claude.
 *  - Its entries leave `.claude/settings.local.json`, which is kept even when that leaves `{}`, since nothing records
 *    whether OpenRig created it. Settings that don't parse as an object are left as they are.
 *  - A legacy cwd collector goes while its bytes are this release's shipped collector's. Other bytes are kept;
 *    migration removes older copies when repointing their owned commands. The instance copy stays.
 *  - `.openrig` and `.claude` go only if they're then empty, never recursively.
 *  - A target `isShared` names (one another seat's directory reaches through a symlink or a hardlink) is left as it is.
 *  Returns what was kept for the person to look at. */
export function cleanupOwnedClaudeCwd(cwd: string, collectorAssetPath: string | null | undefined,
  isShared: (path: string) => boolean = () => false): string[] {
  const kept: string[] = [];
  const settingsPath = nodePath.join(cwd, ".claude", "settings.local.json");
  if (fs.existsSync(settingsPath) && isShared(settingsPath)) kept.push(`${settingsPath}: ${SHARED}`);
  else if (fs.existsSync(settingsPath)) {
    const text = fs.readFileSync(settingsPath, "utf-8");
    let parsed: unknown;
    try { parsed = text.trim() === "" ? {} : JSON.parse(text); } catch { parsed = undefined; }
    if (!isPlainObject(parsed)) kept.push(`${settingsPath}: not a JSON settings object, so it was left as it is`);
    else if (removeOwnedClaudeSettings(parsed)) fs.writeFileSync(settingsPath, JSON.stringify(parsed, null, 2), "utf-8");
  }
  const collectorPath = nodePath.join(cwd, ".openrig", "context-collector.cjs");
  if (fs.existsSync(collectorPath) && isShared(collectorPath)) kept.push(`${collectorPath}: ${SHARED}`);
  else if (fs.existsSync(collectorPath)) {
    let shipped: Buffer | null = null;
    try { shipped = collectorAssetPath ? fs.readFileSync(collectorAssetPath) : null; } catch { shipped = null; }
    if (!shipped) kept.push(`${collectorPath}: couldn't be compared with the shipped collector, so it was kept`);
    else if (fs.lstatSync(collectorPath).isFile()
      && isShippedCollectorBytes(fs.readFileSync(collectorPath), shipped)) fs.unlinkSync(collectorPath);
    else kept.push(`${collectorPath}: not the shipped collector's bytes, so it was kept`);
  }
  for (const dir of [".openrig", ".claude"]) removeIfEmpty(nodePath.join(cwd, dir), isShared);
  return kept;
}
