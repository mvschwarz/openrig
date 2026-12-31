import { readNamedSessionCommand } from "../adapters/session-pane-lookup.js";
import { ACCOUNT_HOME_PROVIDER_ENV, PI_ACCOUNT_HOME_PROVIDER_ENV, RUNTIME_HOME_VAR, type HomeRuntime } from "./seat-runtime-home.js";
import { isLaunchWrapperRuntime, validateLaunchWrapper } from "./launch-wrapper.js";
import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { shellQuote } from "../adapters/shell-quote.js";
import { getOpenRigHome } from "../openrig-compat.js";
import type { CodexRigReachPaths } from "./codex-member-permissions.js";
import { SEAT_NODE_ENV, SEAT_PROJECT_DIR_ENV } from "./claude-core-plugin-env.js";
import { parseLiteralLaunchWords, powershellQuote, renderWindowsLaunch, renderWindowsLaunchArgv, renderWindowsArgvForwarder } from "../adapters/windows-launch.js";
import { resolveWindowsProviderCommand } from "./windows-provider-command.js";
import { resolveWindowsCommand } from "./windows-command.js";
import { buildWindowsOmpLaunch, type OmpLaunchOpts } from "../adapters/omp-seat-protocol.js";
import { readPlatformEnv } from "./platform-env.js";
import { durableNodeExecutable, homebrewNodeExecutable } from "./durable-node-executable.js";
import { SEAT_NOT_PROVEN } from "./claude-seat-token.js";

// Explicit public launch metadata, not a prefix/denylist over credential names.
// Provider keys and OPENRIG_ACTIVITY_HOOK_TOKEN keep their non-typed channel.
export const SEAT_PUBLIC_ENV_KEYS = [
  "OPENRIG_HOME", "OPENRIG_DB", "TMUX_TMPDIR", "OPENRIG_URL", "OPENRIG_HOST", "OPENRIG_PORT",
  "OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "OPENRIG_RUNTIME",
  "OPENRIG_OCCUPANT_GENERATION",
  // Read by permission-answer.cjs's Codex mode.
  "OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS", "OPENRIG_TRANSCRIPTS_LINES",
  "OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS",
  // When Core runs Studio: its UI folder and config (studioSeatEnvironment), for skills that check work with Studio's own rules.
  "OPENRIG_STUDIO_UI_DIR", "OPENRIG_STUDIO_UI_CONFIG",
] as const;

/** The absolute working directory a seat's launch used (#3328): launch metadata for seat-scoped tools such as an MCP
 *  server. Not a permission to write there, and not proof of the current directory (a child may have changed it). */
export const SEAT_LAUNCH_DIR_ENV = "OPENRIG_SEAT_LAUNCH_DIR";

/** The launch-dir variable for a launch that gives its terminal `cwd`. Set whenever that cwd is absolute, so every
 *  respawn's own value replaces a copy an earlier launch left in the tmux session; without an absolute cwd tmux picks
 *  the folder, which OpenRig doesn't know, so the variable is left out. */
export function launchDirEnv(cwd: string | null | undefined): Record<string, string> {
  return cwd && path.isAbsolute(cwd) ? { [SEAT_LAUNCH_DIR_ENV]: cwd } : {};
}

/** The seat-identity variables a launch gives its process, which the tmux session's own copy must follow (#3870).
 *  OPENRIG_NODE goes with the project dir: every launch sets or drops the two together, and the Codex plugin hooks run
 *  only when both are there, so the session's copy must never hold one launch's project dir beside another's
 *  interpreter. OPENRIG_PERMISSION_POLICY is included for the same reason: a keep-pane relaunch gives
 *  the replacement pane its new value with `-e` alone, which tmux doesn't store in the session - without recording it
 *  here too, a later bare respawn or a new pane in that session would start with an earlier, possibly more permissive,
 *  policy. */
export const SEAT_FOLDER_ENV_NAMES = [SEAT_LAUNCH_DIR_ENV, SEAT_PROJECT_DIR_ENV, SEAT_NODE_ENV, "OPENRIG_PERMISSION_POLICY"] as const;

const SEAT_FOLDER_ENV_RETRY_DELAY_MS = 150;

/** #3870: make the tmux session's stored copy of each seat-folder variable this launch's value: set where the launch
 *  gives one, unset where it doesn't. A replacement process gets its own value with `-e`, which tmux doesn't store in the
 *  session, so without this a later bare respawn (a Codex restart in place) or a new pane in the session would start
 *  from an earlier launch's folder. Called after the old process has ended, right before the respawn. Every name is
 *  tried, with one retry after a short delay to absorb a transient failure before giving up on it; the names that
 *  still couldn't be updated are returned for the caller's warning, and never fail the launch. */
export async function recordSeatFolderEnvInSession(tmux: Pick<TmuxAdapter, "setSessionEnv" | "unsetSessionEnv">,
  session: string, launchEnv: Readonly<Record<string, string | undefined>>,
  opts: { sleep?: (ms: number) => Promise<void> } = {}): Promise<string[]> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const failed: string[] = [];
  for (const name of SEAT_FOLDER_ENV_NAMES) {
    const value = launchEnv[name];
    let ok = false;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      try {
        if (value) await tmux.setSessionEnv(session, name, value);
        else await tmux.unsetSessionEnv(session, name);
        ok = true;
      } catch {
        if (attempt === 0) await sleep(SEAT_FOLDER_ENV_RETRY_DELAY_MS);
      }
    }
    if (!ok) failed.push(name);
  }
  return failed;
}

const SEAT_FOLDER_ENV_WARNING_HEAD = "Could not update ";
const SEAT_FOLDER_ENV_WARNING_TAIL = "; the seat runs with this launch's value, "
  + "but a later restart in place or a new pane in that session may start with an earlier launch's folder.";

/** The launch warning for names `recordSeatFolderEnvInSession` couldn't update. It carries no value. */
export function seatFolderEnvWarning(session: string, failed: readonly string[]): string | undefined {
  if (!failed.length) return undefined;
  return `${SEAT_FOLDER_ENV_WARNING_HEAD}${failed.join(" and ")} in tmux session "${session}"${SEAT_FOLDER_ENV_WARNING_TAIL}`;
}

/** The `seatFolderEnvWarning` inside a stored message, so a later attempt that can't redo the update can still report it. */
export function seatFolderEnvWarningIn(text: string | null | undefined): string | undefined {
  const end = text?.indexOf(SEAT_FOLDER_ENV_WARNING_TAIL) ?? -1;
  if (!text || end < 0) return undefined;
  const start = text.lastIndexOf(SEAT_FOLDER_ENV_WARNING_HEAD, end);
  return start < 0 ? undefined : text.slice(start, end + SEAT_FOLDER_ENV_WARNING_TAIL.length);
}

/** The seat's OpenRig identity, which a classic Claude launch reads back from the tmux session before it stages the seat's
 *  token step (readSeatSessionIdentity). */
const SEAT_IDENTITY_ENV_NAMES = ["OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME"] as const;

/** The identity names a launch would write into its session: the ones unset there, when each one that's set already holds
 *  this launch's value. Null when one holds another value (another seat's or another session's), which is never replaced. */
function seatIdentityToRecord(current: Readonly<Record<string, string | undefined>>,
  launch: Readonly<Record<string, string | undefined>>): string[] | null {
  const missing: string[] = [];
  for (const name of SEAT_IDENTITY_ENV_NAMES) {
    if (!launch[name]) return null;
    if (!current[name]) missing.push(name);
    else if (current[name] !== launch[name]) return null;
  }
  return missing;
}

/** #5311: a kept-pane relaunch puts back the seat's identity in a tmux session that lost it (a seat resumed by hand can
 *  leave its session without OPENRIG_NODE_ID and OPENRIG_SESSION_NAME). The respawn gives the new pane both with `-e`,
 *  which tmux doesn't store in the session, and a Claude launch reads them from the session, so without this every
 *  relaunch, a switch's included, left the seat's token step out. The takeover has checked that the pane is in the seat's
 *  bound session, so the names it lacks are written from this launch. A name holding another value is never replaced,
 *  and a session that can't be read or written is left as it is: the launch checks again and says why. */
export async function recordSeatIdentityInSession(tmux: Pick<TmuxAdapter, "getSessionEnv" | "setSessionEnv">,
  session: string, launchEnv: Readonly<Record<string, string | undefined>>): Promise<void> {
  try {
    const current: Record<string, string | undefined> = {};
    for (const name of SEAT_IDENTITY_ENV_NAMES) current[name] = await tmux.getSessionEnv(session, name);
    for (const name of seatIdentityToRecord(current, launchEnv) ?? []) await tmux.setSessionEnv(session, name, launchEnv[name]!);
  } catch { /* the launch's own read of the session reports it */ }
}

export function publicSeatEnvironment(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of SEAT_PUBLIC_ENV_KEYS) {
    const value = readPlatformEnv(env, key, platform);
    if (value !== undefined) result[key] = value;
  }
  if (result.OPENRIG_URL) {
    try {
      const url = new URL(result.OPENRIG_URL);
      if (url.username || url.password || url.search || url.hash) throw new Error("Not a public URL");
    } catch {
      delete result.OPENRIG_URL;
      // The existing tmux environment channel still carries it. Never log its value.
      console.warn("[seat launch] URL omitted from typed metadata; retaining the existing environment channel.");
    }
  }
  return result;
}

/** Locate the CLI paired with this daemon, never a PATH-first global install: its package folder and rig file.
 * The first layout is the bundled CLI; the second is the workspace build.
 */
function pairedCli(): { folder: string; rig: string } {
  for (const relative of ["../../../package.json", "../../../cli/package.json"]) {
    const manifest = path.resolve(import.meta.dirname, relative);
    try {
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      if (pkg.name === "@openrig/cli" && typeof pkg.bin?.rig === "string") {
        return { folder: path.dirname(manifest), rig: path.resolve(path.dirname(manifest), pkg.bin.rig) };
      }
    } catch { /* try the other supported layout */ }
  }
  throw new Error("Paired CLI unavailable");
}

/** The daemon records its paired `rig` command (its Node installation and CLI entry file) in activity-endpoint.json.
 *  The openrig plugin reads this when an app has `rig` on no PATH. Null when there's no paired CLI. */
export function pairedRigCommand(): string[] | null {
  try { return [durableNodeExecutable(), pairedCli().rig]; } catch { return null; }
}

/** The folders a seat's rig reads, for the Codex sandbox check (codexRigReach): the OpenRig home holding the seat's
 * rig link, the paired CLI that link resolves to, and the node running this daemon. rig in the seat runs on the first
 * node on the pane's PATH, which may be another one, so that node is a hint, never a definite gap. Keep Homebrew's
 * stable hook interpreter path rather than resolving it to a keg. A path that can't be found is left out. */
export function seatRigReachPaths(env: Readonly<Record<string, string | undefined>> = {}): Omit<CodexRigReachPaths, "cwd"> {
  const real = (find: () => string) => { try { return realpathSync(find()); } catch { return undefined; } };
  const openrigHome = path.resolve(getOpenRigHome());
  const rigEntry = real(() => pairedCli().rig);
  return { openrigHome, rigInstall: real(() => pairedCli().folder), rigEntry,
    rigAlias: rigEntry ? path.join(rigAliasDirectory(openrigHome, rigEntry), "rig") : undefined,
    node: homebrewNodeExecutable(process.execPath) ?? real(() => process.execPath), home: env.HOME ?? os.homedir(),
    tmpdir: env.TMPDIR ?? process.env.TMPDIR ?? os.tmpdir() };
}

/** The real path of the CLI paired with this daemon: the file every rig link this daemon's launches make points to.
 *  Null when there's no paired CLI here. */
export function pairedRigCliPath(): string | null {
  try { return realpathSync(pairedCli().rig); } catch { return null; }
}

/** The rig link a seat launch makes in OpenRig home `home` for the CLI at `cli` (a real path), as rigBin names it: one
 *  folder per CLI, so a later install's launches never retarget an earlier one's link. */
export function seatRigLinkPath(home: string, cli: string, platform: string = process.platform): string {
  return path.join(rigAliasDirectory(home, cli, process.cwd(), platform), "rig");
}

/** The same alias path is inspected by the advisory and created by the actual launch. */
function rigAliasDirectory(home: string, cli: string, cwd = process.cwd(), platform: string = process.platform): string {
  const identity = createHash("sha256").update(cli);
  if (platform === "win32") identity.update("\0windows-seat-bin-v6");
  return path.resolve(cwd, home, "run", "seat-bin", identity.digest("hex"));
}

/** Only this error's pre-sanitized reason may cross the launch refusal boundary. Never include the rest of the file,
 *  env arguments or assignments: even the first line can contain credentials. Name only a short, single interpreter. */
export class UnsupportedCodexEnvShebangError extends Error {
  readonly reason: string;
  constructor(firstLine: string, completeFirstLine: boolean) {
    const match = /^#![ \t]*\/usr\/bin\/env[ \t]+([A-Za-z0-9][A-Za-z0-9._+-]{0,31})[ \t]*\r?$/.exec(firstLine);
    // `$` can match before a final line terminator; require the whole line, including any unusual bytes, to match.
    // A line truncated by the bounded read may hide arguments after the padding, so only name the
    // interpreter when a newline or EOF establishes that the first line is complete.
    const interpreter = completeFirstLine && match?.[0] === firstLine && match[1] !== "node" ? match[1] : undefined;
    const reason = `Codex env shebang${interpreter ? ` for ${interpreter}` : ""} is unsupported; use a native binary, a direct interpreter shebang (e.g. #!/bin/bash), or #!/usr/bin/env node.`;
    super(reason);
    this.reason = reason;
  }
}
/** A launch refusal whose message is safe to surface as-is: the fixed refusal text plus, when the entry point was
 *  positively identified as unsupported, that error's pre-sanitized reason. Nothing read from the pane, the session
 *  or the entry file is in it, so a caller that would otherwise report a generic refusal may carry it through. */
export class SeatLaunchRefusalError extends Error {}

/** Resolve Codex's POSIX executable (and pinned Node interpreter for `#!/usr/bin/env node`) on `searchPath`. */
export function resolveCodexPosixArgv(searchPath: string, cwd: string): string[] {
  const executable = launchExecutable("codex", searchPath, cwd, false);
  const fd = openSync(executable, "r");
  let firstLine: string, completeFirstLine: boolean;
  try {
    const bytes = Buffer.alloc(512);
    const read = readSync(fd, bytes, 0, bytes.length, 0);
    const head = bytes.subarray(0, read).toString("utf8");
    firstLine = head.split("\n")[0]!;
    completeFirstLine = head.includes("\n") || read < bytes.length;
  } finally { closeSync(fd); }
  if (/^#!\s*\/usr\/bin\/env(?:\s|$)/.test(firstLine)) {
    if (/^#![ \t]*\/usr\/bin\/env[ \t]+node[ \t]*\r?$/.test(firstLine)) {
      // A first line too long for the bounded read may hide an argument after the padding, but it may equally be
      // the supported `env node` entry padded past the read. Refusing it would break a launch that works today,
      // so only a form positively identified as unsupported refuses; launch as before when it can't tell.
      return [launchExecutable("node", searchPath, cwd), executable];
    }
    if (!completeFirstLine && /^#![ \t]*\/usr\/bin\/env(?:[ \t]+(?:n|no|nod)?)?$/.test(firstLine)) {
      // Truncated before the interpreter token is visible or complete: it may yet be `env node`, so don't refuse
      // on suspicion either. Run the entry as an ordinary launch would and let its shebang decide.
      return [executable];
    }
    throw new UnsupportedCodexEnvShebangError(firstLine, completeFirstLine);
  }
  return [executable];
}

/** Pin npm Codex's interpreter as well as its entry file to the probe PATH.
 * Child tools still inherit the pane PATH. Unrecognised env shebang syntax refuses isolated launches with a safe
 * reason; best-effort launches keep the old literal-PATH command instead of guessing its meaning.
 */
function codexEntry(searchPath: string, cwd: string, windows = false, env: Readonly<Record<string, string | undefined>> = {}): string {
  if (windows) {
    const selected = resolveWindowsProviderCommand("codex", { ...env, PATH: searchPath }, cwd);
    return [selected.command, ...selected.prefix].map(shellQuote).join(" ");
  }
  return resolveCodexPosixArgv(searchPath, cwd).map(shellQuote).join(" ");
}

/** Resolve exactly on the daemon launch PATH, without consulting the pane rc. */
export function launchExecutable(name: string, searchPath: string, cwd: string, windows = false): string {
  for (const entry of searchPath.split(path.delimiter)) {
    for (const suffix of windows ? [".exe", ".cmd", ".bat", ""] : [""]) {
      const file = path.resolve(cwd, entry, name + suffix);
      try { accessSync(file, constants.X_OK); if (statSync(file).isFile()) return file; } catch { /* next entry */ }
    }
  }
  throw new Error(`Seat launch requires ${name} on the daemon launch PATH.`);
}

/** Resolve and validate a `launch_wrapper` argv against the daemon launch PATH and daemon cwd. */
export function resolveLaunchWrapperArgv(wrapper: readonly string[], searchPath: string, cwd: string, platform: NodeJS.Platform = process.platform): string[] {
  if (!searchPath) throw new Error("Seat launch requires a daemon launch PATH.");
  const validated = validateLaunchWrapper([...wrapper]);
  if (validated.length === 0) throw new Error("launch_wrapper: must not be an empty array");
  if (platform === "win32") {
    const selected = resolveWindowsCommand(validated, searchPath, readPlatformEnv(process.env, "PATHEXT"), cwd);
    if (!selected[0] || !path.win32.isAbsolute(selected[0]) || !/\.(exe|com)$/i.test(selected[0]) || !statSync(selected[0]).isFile()) {
      throw new Error("launch_wrapper requires a native executable or recognized Node npm entry.");
    }
    return selected;
  }
  return [launchExecutable(validated[0]!, searchPath, cwd), ...validated.slice(1)];
}

/** Reassert only public seat metadata after shell startup. Session identity is
 * read from tmux's launch environment; a successor's reserved identity wins.
 * Credentials stay in the inherited channel. An explicitly selected Codex home
 * is reasserted for Codex only; an unset selection retains the pane's defaults.
 */
/** #3746: what a wrapped classic Claude launch prints when `claude` in the pane's shell is a function or alias, not a file. */
export const WRAPPED_CLAUDE_LOOKUP_REFUSAL = (kind: "function" | "alias"): string =>
  `OpenRig: claude is a shell ${kind} here, and a launch_wrapper needs claude to be an executable file; no agent started.`;

/** Why a Claude seat's token step was left out in a fish or Nushell pane: the step is POSIX shell. */
function shellCantRunTokenStep(shell: string): string {
  return `the seat's pane shell is ${shell === "fish" ? "fish" : "Nushell"}, which can't run the token step`;
}

/** Why a launch's session isn't proven this seat's: the check that stopped it, for a Claude launch that then leaves its token step out. */
const notProvenSeat = (why: string): string => `${why}${SEAT_NOT_PROVEN}`;

/** Fixed names for the pane shells OpenRig recognises, for a launch warning; any other pane command is never named. */
const SHELL_LABELS: ReadonlyMap<string, string> = new Map([["bash", "bash"], ["zsh", "zsh"], ["sh", "sh"], ["dash", "dash"], ["ksh", "ksh"],
  ["mksh", "mksh"], ["fish", "fish"], ["nu", "nu"], ["nu.exe", "nu"]]);

/** The OpenRig identity a seat launch reads from the tmux session's environment, or why it doesn't prove the session is
 *  `nodeId`'s: unset keys or another node's id, in words that carry no value read from the session. A failed read throws. */
async function readSeatSessionIdentity(tmux: Pick<TmuxAdapter, "getSessionEnv">, session: string, nodeId: string | undefined):
  Promise<{ identity: Record<string, string | undefined> } | { problem: string }> {
  const identity: Record<string, string | undefined> = {};
  for (const key of ["OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "OPENRIG_RUNTIME", "OPENRIG_OCCUPANT_GENERATION"]) {
    identity[key] = await tmux.getSessionEnv(session, key);
  }
  if (!identity.OPENRIG_NODE_ID || !identity.OPENRIG_SESSION_NAME) {
    return { problem: notProvenSeat("the tmux session has no OpenRig identity (OPENRIG_NODE_ID or OPENRIG_SESSION_NAME is unset)") };
  }
  if (nodeId !== undefined && identity.OPENRIG_NODE_ID !== nodeId) return { problem: notProvenSeat("the tmux session's OPENRIG_NODE_ID names another seat") };
  return { identity };
}

/** What one read of a seat's tmux session found for its token step: the session doesn't name the seat (`problem`), or it
 *  couldn't be checked now (`unchecked`); null when it names the seat. */
export type ClaudeTokenStepSessionRead = { problem: string } | { unchecked: true } | null;

/** What one read of `session` finds when it would make a kept-pane relaunch's classic Claude launch leave the seat's token
 *  step out: the session doesn't name the seat, and the relaunch won't write the identity it lacks
 *  (recordSeatIdentityInSession; it never replaces another value). `command` makes the same check after that write, so
 *  this can be read before anything is stopped; it's an observation at this read, and the launch checks again. Null when
 *  the session names the seat, or will once the relaunch writes it. `unchecked` when it can't be read now (no tmux
 *  adapter, or the read failed), so the relaunch's own launch decides; a later read may succeed. */
export async function claudeTokenStepSessionProblem(tmux: Pick<TmuxAdapter, "getSessionEnv"> | undefined, session: string, nodeId: string):
  Promise<ClaudeTokenStepSessionRead> {
  if (!tmux) return { unchecked: true };
  try {
    const current: Record<string, string | undefined> = {};
    for (const name of SEAT_IDENTITY_ENV_NAMES) current[name] = await tmux.getSessionEnv(session, name);
    if (seatIdentityToRecord(current, { OPENRIG_NODE_ID: nodeId, OPENRIG_SESSION_NAME: session })?.length) return null;
    const read = await readSeatSessionIdentity(tmux, session, nodeId);
    return "problem" in read ? { problem: read.problem } : null;
  } catch { return { unchecked: true }; }
}

export class SeatLaunchEnvironment {
  private readonly launchPlatform: "posix" | "win32";
  private readonly selectedAccountHome?: (nodeId: string, runtime: string, ignoreAccountHome?: boolean) => string | undefined;
  constructor(private readonly tmux: TmuxAdapter,
    private readonly sessionEnv: Readonly<Record<string, string | undefined>>,
    private readonly daemonCwd: string,
    private readonly cliPath?: string,
    private readonly codexHome?: string,
    platformOrAccountHome: "posix" | "win32" | ((nodeId: string, runtime: string, ignoreAccountHome?: boolean) => string | undefined) = "posix",
    selectedAccountHome?: (nodeId: string, runtime: string, ignoreAccountHome?: boolean) => string | undefined) {
    this.launchPlatform = typeof platformOrAccountHome === "string" ? platformOrAccountHome : "posix";
    this.selectedAccountHome = typeof platformOrAccountHome === "function" ? platformOrAccountHome : selectedAccountHome;
  }

  resolveLaunchWrapper(wrapper: readonly string[]): string[] {
    const platform = this.launchPlatform === "win32" ? "win32" : "linux";
    return resolveLaunchWrapperArgv(wrapper, readPlatformEnv(this.sessionEnv, "PATH", platform) ?? "", this.daemonCwd, platform);
  }

  /** Launch environment defaults for probing the Codex binary this seat launches (#5016). */
  codexProbeContext(): { searchPath?: string; daemonCwd: string; codexHome?: string; platform: NodeJS.Platform; baseEnv: Readonly<Record<string, string | undefined>> } {
    const platform: NodeJS.Platform = this.launchPlatform === "win32" ? "win32" : "linux";
    return {
      searchPath: readPlatformEnv(this.sessionEnv, "PATH", platform),
      daemonCwd: this.daemonCwd,
      codexHome: this.codexHome,
      platform,
      baseEnv: this.sessionEnv,
    };
  }

  /** The persisted account selection, also used to decide whether a bare launch fallback is safe. */
  accountHome(nodeId: string, runtime: string, ignoreAccountHome = false): string | undefined {
    return this.selectedAccountHome?.(nodeId, runtime, ignoreAccountHome);
  }

  private rigBin(): string {
    const cli = realpathSync(this.cliPath ?? pairedCli().rig);
    accessSync(cli, constants.X_OK);
    const instanceHome = readPlatformEnv(this.sessionEnv, "OPENRIG_HOME", this.launchPlatform === "win32" ? "win32" : "linux");
    if (!statSync(cli).isFile() || !instanceHome) throw new Error("Paired CLI or instance home unavailable");
    // Separate aliases for concurrent installed versions; never retarget another
    // daemon's link. Only rig is exposed, not the other tools in a shared bin.
    const bin = rigAliasDirectory(instanceHome, cli, this.daemonCwd, this.launchPlatform);
    mkdirSync(bin, { recursive: true });
    if (this.launchPlatform === "win32") {
      // PowerShell, native cmd and Git Bash each need their own argument-preserving entry.
      // Keep the batch entry ASCII: cmd decodes script literals using its code
      // page. %~dp0 expands the Unicode sibling path without decoding it again.
      if (/[\r\n"]/.test(process.execPath + cli)) throw new Error("Unsupported Windows executable path");
      const shims: Record<string, string> = {
        // Windows PowerShell 5 needs a BOM to decode non-ASCII fixed paths.
        "rig.ps1": `\uFEFF${renderWindowsArgvForwarder(process.execPath, [cli])}exit $LASTEXITCODE\n`,
        "rig.cmd": `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0rig.ps1" %*\r\n`,
        rig: `#!/bin/sh\nexec ${shellQuote(process.execPath.replace(/\\/g, "/"))} ${shellQuote(cli.replace(/\\/g, "/"))} "$@"\n`,
      };
      for (const [name, content] of Object.entries(shims)) {
        const shim = path.join(bin, name);
        try { writeFileSync(shim, content, { flag: "wx", mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        if (readFileSync(shim, "utf8") !== content) throw new Error("Seat bin content differs from the paired CLI");
      }
      if (readdirSync(bin).some(name => !(name in shims))) throw new Error("Seat bin is not rig-only");
      return bin;
    }
    const link = path.join(bin, "rig");
    try { symlinkSync(cli, link); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (readlinkSync(link) !== cli || readdirSync(bin).some(name => name !== "rig")) throw new Error("Seat bin is not rig-only");
    return bin;
  }

  /** The seat rig link's folder that command() puts first on a launched agent's PATH, made if it's missing, for a launch
   *  that builds its own environment (a managed Claude launch). Null when it can't be made: that launch keeps its PATH,
   *  as command() falls back to the previous command. */
  seatRigBin(): string | null {
    try { return this.rigBin(); } catch { return null; }
  }

  /** Build an identity-bound child command, scrubbing inherited credentials for a selected account home or refusing its launch. */
  async command(session: string, command: string, target: { cwd?: string; codexCwd?: string; nodeId?: string; generation?: string; runtime?: string;
    /** The seat's own CODEX_HOME when it declares one; it wins over the daemon's. */
    codexHome?: string;
    accountHome?: string | null;
    launchWrapper?: readonly string[];
    /** Community launcher assignments precede the wrapper and native command. */
    launcherPrefix?: string;
    /** A runner may wrap its child while still requiring a verified launch environment itself. */
    failClosed?: true;
    /** The command is an OpenRig Pi-protocol runner launch (Pi or a pi-rpc harness): on Windows its leading
     *  assignments are the runner's environment, as for Pi. */
    runnerLaunch?: true;
    /** A pinned Claude command already names its executable. */
    claudeShellLookup?: false;
    /** Classic Claude only: a file the pane shell writes what its `claude` lookup found to, before Claude starts: the file's
     *  path, or `alias` or `function` (never an alias's text). The launch's record reads it, so it names the start path
     *  the shell actually used rather than a `claude` looked up again on Claude's own PATH. */
    claudeLookupFile?: string;
    /** A native Windows OMP terminal UI launch, rendered from its options: its POSIX command isn't a word list. */
    nativeOmp?: OmpLaunchOpts;
    /** A Codex seat's opt-in PermissionRequest pre-review window, in whole seconds (0/undefined = off,
     *  the pre-feature byte-identical path). Resolved once at the call site from runtime.codex.prereview_window_seconds. */
    prereviewWindowSeconds?: number;
    /** In-place restart only: the shell that will run this command. The pane foreground is the running agent, so it is not probed. Set => a refusal throws. */
    launchShell?: string;
    /** A Claude seat's own token step (claude-seat-token.ts), run before Claude in the staged subshell. Not in a fish or
     *  Nushell pane: a caller whose command comes back without it knows the token wasn't applied, and one whose command
     *  carries it stages it with sendShellCommand's `posix`, so a POSIX shell runs it. */
    claudeTokenStep?: string;
    /** Told why the returned command leaves `claudeTokenStep` out, for the launch's not-applied warning. The reason names
     *  the failed check and never a value read from the pane or the session. */
    onClaudeTokenOmitted?: (reason: string) => void;
    /** The legacy pod-less Codex resume only (#3703, Root 12-08): when the correction fails for a selected account home or a
     *  launch wrapper, start anyway on that home with inherited provider keys removed (and through the wrapper), and tell
     *  this callback what wasn't corrected, instead of refusing. Its text names the failed check, never a value read. */
    startOnFailedCorrection?: (warning: string) => void } = {}): Promise<string> {
    const accountHome = target.accountHome !== undefined ? target.accountHome : (target.nodeId && target.runtime ? this.accountHome(target.nodeId, target.runtime) : undefined);
    const clearing = target.accountHome === null;
    const wrapped = target.launchWrapper?.length ? target.launchWrapper : undefined;
    const configuredHome = clearing && target.nodeId && target.runtime ? this.selectedAccountHome?.(target.nodeId, target.runtime, true) : undefined;
    const homeVar = RUNTIME_HOME_VAR[target.runtime as HomeRuntime];
    const clearStep = clearing && homeVar ? `unset ${homeVar}; ${configuredHome !== undefined ? `export ${homeVar}=${shellQuote(configuredHome)}; ` : ""}` : "";
    const codexHome = (target.runtime === "codex" ? accountHome : undefined) ?? target.codexHome ?? this.codexHome;
    const platform = this.launchPlatform === "win32" ? "win32" : "linux";
    const searchPath = readPlatformEnv(this.sessionEnv, "PATH", platform);
    const selectedPiHome = target.runtime === "pi" ? accountHome ?? configuredHome : undefined;
    const scrub = target.runtime === "pi" ? [...ACCOUNT_HOME_PROVIDER_ENV, ...PI_ACCOUNT_HOME_PROVIDER_ENV] : ACCOUNT_HOME_PROVIDER_ENV;
    const accountStep = clearStep + (accountHome || selectedPiHome ? `unset ${scrub.join(" ")}; ` : "");
    const codexEnv = target.codexCwd !== undefined
      ? [searchPath ? `PATH=${shellQuote(searchPath)}` : "", codexHome ? `CODEX_HOME=${shellQuote(codexHome)}` : ""].filter(Boolean)
      : [];
    // The identity path's always-set override, including "0": a fallback that still starts Codex must not
    // leave a stale inherited window value in its place (or drop a managed positive one).
    const codexWindow = target.runtime === "codex" ? `OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS=${target.prereviewWindowSeconds ?? 0}` : "";
    const program = (target.launcherPrefix ?? "") + command;
    const fallback = codexEnv.length || codexWindow ? `env ${[...codexEnv, codexWindow].filter(Boolean).join(" ")} ${program}` : program;
    let shell = "";
    // Set once the session proves it's this seat's; only then does a failed correction keep the seat's token step.
    let identityProven = false;
    // Why the session isn't proven this seat's yet, for a Claude launch that then leaves its token step out.
    let unproven = notProvenSeat("the seat's pane shell couldn't be read");
    try {
      // Nushell does not expand "$PATH". Keep its pre-existing literal command.
      shell = path.basename(target.launchShell ?? await readNamedSessionCommand(this.tmux, session) ?? "").replace(/^-/, "");
      unproven = notProvenSeat("the tmux session's OpenRig identity couldn't be read");
      if (shell === "nu" || shell === "nu.exe" || (this.launchPlatform !== "win32" && (accountHome || clearing || wrapped || target.failClosed) && !["bash", "zsh", "sh", "dash", "ksh", "mksh"].includes(shell))) throw new Error("Non-POSIX pane");
      // Pi keeps its existing command on shells where this PATH expression is not supported.
      if (this.launchPlatform !== "win32" && target.runtime === "pi" && !["bash", "zsh", "sh", "dash", "ksh"].includes(shell)) {
        throw new Error("Unsupported Pi pane shell");
      }
      const read = await readSeatSessionIdentity(this.tmux, session, target.nodeId);
      if ("problem" in read) {
        unproven = read.problem;
        throw new Error("Seat launch requires the session's OpenRig identity for the intended node.");
      }
      const identity = read.identity;
      identityProven = true;
      // Handover respawns an existing pane with -e; tmux's session environment
      // still names the predecessor. The caller owns the reserved generation.
      if (target.runtime !== undefined) identity.OPENRIG_RUNTIME = target.runtime;
      if (target.generation !== undefined) identity.OPENRIG_OCCUPANT_GENERATION = target.generation;
      // Always set for codex, including "0": a hook built before this feature never reads the var, so
      // behaviour for it stays byte-identical. Setting "0" explicitly (rather than leaving it unset)
      // also clears a stale positive value otherwise inherited from this.sessionEnv.
      if (target.runtime === "codex") identity.OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS = String(target.prereviewWindowSeconds ?? 0);
      // Codex help/preflight uses the daemon PATH. Preserve its executable and
      // interpreter selection while child tools retain the user's PATH.
      if (target.codexCwd !== undefined) {
        if (!searchPath || !command.startsWith("codex ")) throw new Error("Expected a Codex launch command and PATH.");
        command = codexEntry(searchPath, target.codexCwd, this.launchPlatform === "win32", this.sessionEnv) + command.slice(5);
      }
      let wrapperArgv: string[] = [];
      if (wrapped) {
        if (!isLaunchWrapperRuntime(target.runtime) || target.runtime === "pi") {
          throw new Error("Unsupported launch_wrapper runtime.");
        }
        wrapperArgv = this.resolveLaunchWrapper(wrapped);
      }
      const prefix = wrapperArgv.length ? wrapperArgv.map(shellQuote).join(" ") + " " : "";
      const binDir = this.rigBin();
      const env: Record<string, string> = { OPENRIG_TRANSCRIPTS_LINES: "", OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS: "", ...publicSeatEnvironment(this.sessionEnv, platform), ...publicSeatEnvironment(identity, platform) };
      if (target.codexCwd !== undefined && codexHome) env.CODEX_HOME = codexHome;
      if (accountHome && target.runtime === "claude-code") env.CLAUDE_CONFIG_DIR = accountHome;
      if (target.runtime === "pi" && selectedPiHome) env.PI_CODING_AGENT_DIR = selectedPiHome;
      if (this.launchPlatform === "win32") {
        if (!searchPath) throw new Error("Launch PATH unavailable");
        if (target.nativeOmp) {
          return buildWindowsOmpLaunch(target.nativeOmp, { searchPath, pathExt: readPlatformEnv(this.sessionEnv, "PATHEXT", platform),
            resolveCwd: this.daemonCwd, seatEnv: env, wrapper: wrapperArgv, prependPath: binDir });
        }
        if (target.launcherPrefix) {
          // The community adapter emits nested /usr/bin/env calls. Apply their
          // assignments and removals to the native child instead.
          const words = parseLiteralLaunchWords(target.launcherPrefix);
          const remove: string[] = accountHome ? [...scrub] : [];
          for (let i = 0; i < words.length; i++) {
            const word = words[i]!;
            if (word === "/usr/bin/env") continue;
            if (word === "-u") {
              const key = words[++i]!;
              delete env[key];
              remove.push(key);
            } else {
              const equals = word.indexOf("=");
              env[word.slice(0, equals)] = word.slice(equals + 1);
            }
          }
          const argv = resolveWindowsCommand(parseLiteralLaunchWords(command), `${binDir}${path.delimiter}${searchPath}`,
            readPlatformEnv(this.sessionEnv, "PATHEXT", platform), target.cwd);
          return renderWindowsLaunchArgv([...wrapperArgv, ...argv], env, { prependPath: binDir, remove });
        }
        env.PATH = `${binDir}${path.delimiter}${searchPath}`;
        // Classic Claude prefixes command-scoped assignments (renderer, resume
        // marker, compaction packet root), and the native Pi runner command its
        // launch PATH. Decode every leading assignment word into the child
        // environment, as a POSIX shell would.
        if (target.runtime === "claude-code" || target.runtime === "pi" || target.runnerLaunch) {
          const words = parseLiteralLaunchWords(command);
          while (words[0] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
            const assignment = words.shift()!;
            const equals = assignment.indexOf("=");
            env[assignment.slice(0, equals)] = assignment.slice(equals + 1);
          }
          // The classic builders pin an executable with POSIX `exec`. Native
          // ProcessStartInfo already starts that executable directly; `exec`
          // is not a Windows executable and must not become FileName.
          if (target.runtime === "claude-code" && words[0] === "exec") words.shift();
          if (!words[0]) throw new Error("Pinned launch executable unavailable");
          command = words.map(shellQuote).join(" ");
        }
        if (clearing && homeVar && configuredHome !== undefined) env[homeVar] = configuredHome;
        // Resolution above pins the selected runtime/interpreter. Its child tools
        // retain the pane's post-startup PATH, as on POSIX; expose only paired rig.
        delete env.PATH;
        return renderWindowsLaunch(prefix + command, env, {
          prependPath: binDir,
          remove: [...(accountHome || selectedPiHome ? scrub : []), ...(clearing && homeVar ? [homeVar] : [])],
          ...(target.claudeTokenStep ? { beforeStart: target.claudeTokenStep } : {}),
        });
      }
      if (target.runtime === "pi") {
        if (selectedPiHome) env.PI_CODING_AGENT_DIR = selectedPiHome;
      }
      // Classic Claude may be an rc alias or function, not a PATH executable.
      // Its caller sources the staged command in a pane-shell subshell. Leading
      // assignments preserve shell lookup; /usr/bin/env would bypass it.
      if (target.runtime === "claude-code") {
        const assignments = Object.entries(env).map(([key, value]) => `${key}=${shellQuote(value)}`);
        const launch = `${accountStep}${accountHome && target.claudeTokenStep ? `${target.claudeTokenStep} && ` : ""}${assignments.join(" ")} PATH=${shellQuote(binDir)}:"$PATH" ${command}`;
        // The token step is POSIX shell, and its caller stages it with sendShellCommand's `posix`: sourced in a POSIX pane,
        // run by /bin/sh anywhere else, never sourced by fish. So only a fish pane gets the command without it. A pane that
        // reads as Claude, as nothing or as another shell keeps it; reading those as "not POSIX" dropped the step while
        // Claude still started.
        const token = !accountHome && target.claudeTokenStep && shell !== "fish" ? [target.claudeTokenStep] : [];
        if (!accountHome && target.claudeTokenStep && !token.length) target.onClaudeTokenOmitted?.(shellCantRunTokenStep(shell));
        if (target.claudeShellLookup === false) return [...token, launch].join("\n");
        // What the shell's lookup found, by the shape of `command -v`'s answer and never its text, for the launch's record.
        // An alias is matched first: its text can hold a slash (`alias claude='/opt/bin/claude --flag'`) without being a
        // path, and ksh93 answers with the alias's quoted text alone ('…', or $'…' when it holds a quote). A relative answer
        // (a relative PATH entry, in bash) is made absolute against the pane's directory, where it was looked up.
        const lookupRecord = target.claudeLookupFile ? [
          "case \"$_openrig_claude_executable\" in 'alias '*|\\'*|\\$\\'*) _openrig_claude_lookup=alias ;; " +
            "/*) _openrig_claude_lookup=\"$_openrig_claude_executable\" ;; */*) _openrig_claude_lookup=\"$PWD/$_openrig_claude_executable\" ;; " +
            "'') _openrig_claude_lookup=none ;; *) _openrig_claude_lookup=function ;; esac",
          `printf '%s\\n' "$_openrig_claude_lookup" > ${shellQuote(target.claudeLookupFile)} 2>/dev/null || :`,
        ] : [];
        // ksh calls a function without exporting a leading assignment that isn't already
        // exported, so it keeps the form above, where every assignment reaches Claude. ksh and mksh, which source the
        // launch as bash does, record their lookup first.
        if (!["bash", "zsh", "sh", "dash"].includes(shell)) {
          if (wrapped) throw new Error("Non-POSIX pane");
          const kshLookup = ["ksh", "mksh"].includes(shell) && lookupRecord.length
            ? ["_openrig_claude_executable=$(command -v claude) || _openrig_claude_executable=", ...lookupRecord] : [];
          return [...kshLookup, ...token, launch].join("\n");
        }
        // A file command must replace the staging subshell so tmux observes
        // Claude as the foreground process. Keep aliases/functions intact and
        // pass the original leading assignments through a subshell-local function.
        // The constant eval defers function-name parsing until alias lookup is ruled out.
        return [
          `if _openrig_claude_executable=$(command -v claude) && ${wrapped ? '[ "$_openrig_claude_executable" != claude ] && ' : ''}[ -f "$_openrig_claude_executable" ] && [ -x "$_openrig_claude_executable" ]; then`,
          '  case "$_openrig_claude_executable" in',
          ...(wrapped ? [`    */*) eval ${shellQuote(`claude() { exec ${prefix}"$_openrig_claude_executable" "$@"; }`)} ;;`]
            : ['    */*) eval \'claude() { exec "$_openrig_claude_executable" "$@"; }\' ;;']),
          '  esac',
          // A launch_wrapper needs claude's executable file. A function or alias named claude may carry the person's settings,
          // so it isn't looked past; the refusal names which it is, by the shape of `command -v`'s answer, never its text.
          ...(wrapped ? [...lookupRecord, ...token, launch, 'else', '  case "$_openrig_claude_executable" in',
            `    'alias '*) printf '%s\\n' '${WRAPPED_CLAUDE_LOOKUP_REFUSAL("alias")}' >&2 ;;`,
            "    */*|'') printf '%s\\n' 'OpenRig: launch_wrapper unavailable; no agent started.' >&2 ;;",
            `    *) printf '%s\\n' '${WRAPPED_CLAUDE_LOOKUP_REFUSAL("function")}' >&2 ;;`,
            '  esac', '  false', 'fi']
            : ['fi', ...lookupRecord, ...token, launch]),
        ].join("\n");
      }
      // A clear's configured Codex home, which the account step's export would set, is an assignment for the env form below.
      // A home already assigned keeps winning over it, as it does over the export.
      if (target.runtime === "codex" && clearing && configuredHome !== undefined && env.CODEX_HOME === undefined) env.CODEX_HOME = configuredHome;
      const assignments = Object.entries(env).map(([key, value]) => shellQuote(`${key}=${value}`));
      // A Codex or long Pi command is exec'd from a staged script, and exec takes one command: `exec unset …; …` started no
      // agent. Its account step goes to env as -u instead (the selected home is already an assignment above).
      if ((target.runtime === "pi" || target.runtime === "codex") && accountStep) {
        const unset = [...(clearing && homeVar ? [homeVar] : []), ...(accountHome || selectedPiHome ? scrub : [])];
        return `/usr/bin/env ${unset.map((name) => `-u ${name}`).join(" ")} ${assignments.join(" ")} PATH=${shellQuote(binDir)}:"$PATH" ${target.launcherPrefix ?? ""}${prefix}${command}`;
      }
      return `${accountStep}/usr/bin/env ${assignments.join(" ")} PATH=${shellQuote(binDir)}:"$PATH" ${target.launcherPrefix ?? ""}${prefix}${command}`;
    } catch (error) {
      if (this.launchPlatform === "win32") throw new Error("Experimental Windows launch environment could not be prepared; no POSIX fallback was typed.");
      const reason = error instanceof UnsupportedCodexEnvShebangError ? error.reason : undefined;
      const detail = reason ? ` ${reason}` : "";
      // #3703 (Root, 12-08): a legacy Codex resume warns and starts. Inherited provider keys are still removed, Codex reads the
      // selected account's home (never the daemon's or the pane's), and the warning says the session identity wasn't added.
      // A wrapper that can't be resolved keeps the refusal below; that check isn't the correction.
      if (target.startOnFailedCorrection && target.runtime === "codex" && target.codexCwd !== undefined && !target.failClosed
        && target.launchShell === undefined && !clearing && (accountHome || wrapped)) {
        let wrapper: string | undefined = "";
        if (wrapped) { try { wrapper = this.resolveLaunchWrapper(wrapped).map((arg) => shellQuote(arg)).join(" ") + " "; } catch { wrapper = undefined; } }
        if (wrapper !== undefined) {
          const posix = !["nu", "nu.exe"].includes(shell) && ["bash", "zsh", "sh", "dash", "ksh", "mksh"].includes(shell);
          // The pane's command is whatever tmux reports, so only a fixed label for a shell OpenRig recognises is named (#3703 r2 F1).
          const label = SHELL_LABELS.get(shell);
          const why = reason ?? (!posix ? (label ? `the pane's shell (${label}) isn't one OpenRig corrects a launch in` : "the pane's shell is an unsupported or unreadable one")
            : !identityProven ? unproven : "the launch environment couldn't be prepared");
          const kept = [accountHome ? "on the selected account's home (CODEX_HOME) with inherited provider keys removed" : "",
            wrapped ? "through its launch wrapper" : ""].filter(Boolean).join(", ");
          console.warn("[seat launch] Environment correction unavailable; legacy Codex resume started with a warning." + detail);
          target.startOnFailedCorrection(`${session}: OpenRig couldn't correct this Codex resume's launch environment (${why}), so it started without OpenRig's session identity and rig commands, ${kept}.`);
          const unset = accountHome ? scrub.map((name) => `-u ${name} `).join("") : "";
          return `env ${unset}${[...codexEnv, codexWindow].filter(Boolean).join(" ")} ${wrapper}${program}`;
        }
      }
      // This best-effort correction is not a new launch admission gate. Only codexEntry's branded reason is safe to
      // surface; transport and other errors may contain environment values.
      console.warn((wrapped || target.failClosed ? "[seat launch] launch_wrapper unavailable; no agent started."
        : accountHome || clearing ? "[seat launch] Isolated account launch unavailable; no agent started."
        : "[seat launch] Environment correction unavailable; using the previous launch command.") + detail);
      if (target.launchShell !== undefined || target.failClosed) throw new SeatLaunchRefusalError("launch_wrapper unavailable; no agent started." + detail);
      // The seat's token step doesn't depend on a correction that failed once the session proved it's this seat's, so
      // the previous command keeps it. A session that didn't prove that (no OpenRig identity, or another node's) gets
      // the previous command without it, as before.
      const token = identityProven && target.runtime === "claude-code" && target.claudeTokenStep && !["fish", "nu", "nu.exe"].includes(shell)
        ? `${target.claudeTokenStep}\n` : "";
      // The launches that start no agent (a wrapper or an isolated account that's unavailable) aren't a token fallback.
      if (!wrapped && !accountHome && !clearing && target.runtime === "claude-code" && target.claudeTokenStep && !token) {
        target.onClaudeTokenOmitted?.(["fish", "nu", "nu.exe"].includes(shell) ? shellCantRunTokenStep(shell) : unproven);
      }
      return wrapped ? `printf '%s\\n' ${shellQuote("OpenRig: launch_wrapper unavailable; no agent started." + detail)} >&2; false`
        : accountHome || clearing ? `printf '%s\\n' ${shellQuote("OpenRig: isolated account launch unavailable; no agent started." + detail)} >&2; false`
        : token + fallback;
    }
  }
}
