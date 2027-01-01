import { execFile } from "node:child_process";
import { accessSync, closeSync, constants, openSync, readSync, realpathSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { RigEvent } from "./types.js";
import { launchDirEnv, publicSeatEnvironment, resolveLaunchWrapperArgv } from "./seat-launch-environment.js";
import { readPlatformEnv } from "./platform-env.js";
import { prepareWindowsJobProcess } from "./windows-job-process.js";
import { recognizedWindowsClaudeScript, resolveWindowsProviderCommand } from "./windows-provider-command.js";
import { renderWindowsManagedLaunch } from "../adapters/windows-launch.js";
import { SEAT_ENV_KEYS_VAR, SEAT_PROXY_CA_ENV_VARS, parseStoredSeatEnv, validateSeatEnvName } from "./seat-env.js";
import { CLAUDE_PLUGIN_DIRS_ENV, SEAT_NODE_ENV, SEAT_PROJECT_DIR_ENV, seatCorePluginDir } from "./claude-core-plugin-env.js";
import { seatSkillPluginDirForNode } from "./seat-skill-storage.js";
import { shellQuote } from "../adapters/shell-quote.js";
import { claudeClassicRendererEnvPrefix } from "../adapters/yolo-mode.js";
import { parseClaudePermissionModes } from "./permission-drift.js";
import { NativePermissionSupportUnavailable, validateNativePermissionSelection } from "./native-permission-selection.js";
import { seatLaunchAdditionsForLaunch } from "./seat-launch-additions.js";
import { NO_SESSION_BUS } from "./seat-runtime-dir.js";
import { ACCOUNT_HOME_PROVIDER_ENV, seatAccountHome, effectiveRuntimeHome } from "./seat-runtime-home.js";
import { claudeSeatTokenAbortedNotice, claudeSeatTokenFallbackNotice, claudeSeatTokenFileProblem, claudeSeatTokenOutrankedNotice, claudeSeatTokenStartProblem, claudeSeatTokenStep,
  claudeSeatTokenUnknownNotice, readClaudeSeatTokenRecord, readClaudeSeatTokenRef, type ClaudeSeatTokenRef } from "./claude-seat-token.js";
import { launchResultRoot, newLaunchAttempt, type LaunchAttempt } from "./community-harness-launch-result.js";
import { isolatedClaudeAccountProblem, OUTRANKING_TOKEN_ENV, projectRootForLocalSettings, settingsFileConflicts, type CredentialConflict, type CredentialPrecedence } from "./claude-credential-precedence.js";

export interface ClaudeLaunchTarget {
  /** A running seat's verified executable, carried through its in-place continuation. */
  executable?: string;
  /** The verified npm entry paired with the running seat's Node executable. */
  script?: string;
  continuationConfigDir?: string | null;
  nodeId: string;
  cwd?: string;
  session?: string;
  pane?: string | null;
  /** A successor may have a reserved generation before its tenure is committed. */
  generation?: string;
  /** The staged successor's isolated account home, before it is committed. */
  accountHome?: string | null;
  accountToken?: ClaudeSeatTokenRef | null;
  /** The seat's `launch_wrapper`: resolved on the launch PATH here, and placed in front of the frozen executable. */
  launchWrapper?: readonly string[];
  /** Slice 16: a Claude successor staged beside the seat's current occupant on another runtime (from #1214 by
   *  Aschenbath). The seat still records that occupant until the switch commits; it must still be bound exactly. */
  runtimeSwitch?: { fromRuntime: string; session: string; pane: string; generation: string };
  /** The existing Claude binding, for a staged fork on the seat's unchanged account. */
  claudeForkFrom?: { session: string; pane: string; generation: string };
  /** A resume, which waits for Claude to start: its token step records what it did, for the launch to read afterwards. */
  recordToken?: boolean;
  /** #3245: `launch.claude_sideload` as this launch's operation read it (default on): off, no plugin folder is forwarded. */
  claudeSideload?: boolean;
}

/** A launch's token step, and where it records what it did as Claude started (or why it can't). */
export interface ClaudeSeatTokenLaunch {
  ref: ClaudeSeatTokenRef; step: string; warnings: readonly string[];
  record?: LaunchAttempt; recordProblem?: string;
}

interface TargetSnapshot {
  nodeId: string; runtime: string; cwd: string | null; bindingId: string | null;
  session: string | null; pane: string | null; generation: string | null;
}

/** The kernel runs a file as a script only when its first two bytes are `#!`. A managed launch's frozen executable is
 *  then not the process that ends up running, so its path can't prove the launched Claude. Nothing past those two bytes
 *  is read; an unreadable, empty or one-byte file is not a script. */
export function fileStartsWithShebang(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(2);
    return readSync(fd, head, 0, 2, 0) === 2 && head[0] === 0x23 && head[1] === 0x21;
  } catch { return false; }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* nothing to release */ } }
}

/** Dynamic choices use the managed launch environment, not an interactive shell's
 * aliases or startup files. No cache and no persisted environment/credentials.
 * The help child has only the capability environment. Launch adds the existing
 * managed identity/auth channel by variable NAME, never secret values in text.
 */
const MANAGED_LAUNCH_KEYS = ["PATH", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN"];

/** Claude Code's optional session-quality survey asks for a rating in the terminal, where it can take input meant for an
 *  unattended seat. OpenRig starts Claude with it off (`1`), or with the daemon's own value when OpenRig was started with
 *  this variable set, unless the seat's environment names it: its rig or member `env:` or a one-off `rig up --env` name.
 *  A named value is the seat's choice and is passed as any other, `0` included (Claude Code reads only 1, true, yes and on
 *  as turning it off). */
export const CLAUDE_FEEDBACK_SURVEY_ENV = "CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY";

const PANE_TERMINAL_KEYS = ["TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES",
  "LC_COLLATE", "LC_NUMERIC", "LC_TIME", "LC_MONETARY"];

/** The person's editor and display session, so a managed seat behaves like a plain one for Claude's external-editor
 *  action (EDITOR, VISUAL; Claude falls back to VS Code without them) and for image paste, which runs
 *  `xclip || wl-paste` (DISPLAY with XAUTHORITY reach X11; WAYLAND_DISPLAY reaches the compositor, see below). Names only:
 *  the pane supplies the values. Left out: XDG_SESSION_TYPE and XDG_CURRENT_DESKTOP, which neither path reads. A pane's
 *  XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS are forwarded only as OpenRig's own pair (seat-runtime-dir.ts, below):
 *  sd-bus, GDBus and libdbus fall back to $XDG_RUNTIME_DIR/bus when the address is unset, so a runtime directory alone
 *  would hand the seat the session bus (the keyring, notifications) that the cleared environment keeps out. */
const PANE_SESSION_KEYS = ["EDITOR", "VISUAL", "DISPLAY", "XAUTHORITY"];

/** WAYLAND_DISPLAY without XDG_RUNTIME_DIR: a client resolves a relative socket name against XDG_RUNTIME_DIR, but an
 *  absolute path needs nothing else. The pane shell computes the value into a variable ahead of the environment reset: an absolute
 *  value is kept, a relative one is joined to the pane's XDG_RUNTIME_DIR, and a relative one with no XDG_RUNTIME_DIR (or
 *  an unset or empty one) leaves the variable empty, so the name is never forwarded. An assignment is not word-split or
 *  globbed, so a value with a space or a `*` arrives whole. The case patterns are balanced `(…)` so that shells that
 *  mis-parse an unbalanced `)` inside `$(…)` (bash before 4.0, a macOS /bin/sh) accept it. The variable stays in the
 *  shell that runs the command, which is a staged `/bin/sh` script for a managed launch; the final environment excludes it. */
const WAYLAND_DISPLAY_VAR = "__openrig_wayland_display";
const WAYLAND_DISPLAY_ASSIGNMENT = `${WAYLAND_DISPLAY_VAR}=$(case "\${WAYLAND_DISPLAY-}" in (/*) printf %s "$WAYLAND_DISPLAY";; `
  + `(?*) if [ -n "\${XDG_RUNTIME_DIR-}" ]; then printf %s/%s "$XDG_RUNTIME_DIR" "$WAYLAND_DISPLAY"; fi;; esac)`;

export class ClaudeManagedLaunch {
  constructor(private readonly db: Database.Database,
    private readonly sessionEnv: Readonly<Record<string, string | undefined>>,
    private readonly rendererEnv: Readonly<NodeJS.ProcessEnv>,
    /** Reads one variable from a seat's tmux session environment (the daemon's tmux adapter). */
    private readonly readSessionEnv?: (session: string, key: string) => Promise<string | undefined>,
    /** Where the daemon vendors its plugins; default is `plugins` under the OpenRig home (tests). */
    private readonly pluginsDir?: string,
    private readonly platform: NodeJS.Platform = process.platform) {}

  /** Names the seat's rig and member declare in `env:`, plus any one-off `rig up --env` names the
   *  launch recorded on the tmux session. Their values are already in the pane shell, which is
   *  where the launch forwards them from. The launch keeps ownership of its own variables. A launch passes its
   *  `launch.claude_sideload` (#3245), which decides the plugin variable; a check of token names passes none. */
  private async seatEnvKeys(nodeId: string, session: string | undefined, sideload?: boolean): Promise<string[]> {
    const keys = new Set<string>();
    try {
      const row = this.db.prepare(`SELECT n.env_json AS member, r.env_json AS rig
        FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?`).get(nodeId) as { member: string | null; rig: string | null } | undefined;
      for (const json of [row?.rig, row?.member]) for (const key of Object.keys(parseStoredSeatEnv(json) ?? {})) keys.add(key);
    } catch { /* A database from before seat env has no columns to read. */ }
    // A seat that selected the shipped openrig-core plugin has the plugin variable in its pane (the launch, or a
    // handover's respawned pane, put it there). The session's own name list can predate that, so name it here too.
    if (sideload && (seatCorePluginDir({ id: nodeId, runtime: "claude-code" }, this.db, sideload, undefined, this.pluginsDir)
      || seatSkillPluginDirForNode(this.db, nodeId)
      || (seatLaunchAdditionsForLaunch(this.db, nodeId, sideload).additions?.pluginDirs.length ?? 0) > 0)) keys.add(CLAUDE_PLUGIN_DIRS_ENV);
    if (session && this.readSessionEnv) {
      // A one-off name is a convenience on top of the declared ones. If tmux can't be read, the
      // launch proceeds as it would for a seat with no one-off names.
      try {
        for (const key of (await this.readSessionEnv(session, SEAT_ENV_KEYS_VAR) ?? "").split(",")) {
          if (key) keys.add(key);
        }
      } catch { /* No one-off names. */ }
    }
    // #3245: with launch.claude_sideload off the variable is never forwarded, whatever put it in the pane.
    if (sideload === false) keys.delete(CLAUDE_PLUGIN_DIRS_ENV);
    return [...keys].filter(key => validateSeatEnvName(key) === null && !MANAGED_LAUNCH_KEYS.includes(key));
  }

  /** Whether `names` holds the survey variable, by the platform's own name matching. */
  private namesFeedbackSurvey(names: readonly string[]): boolean {
    return names.some(key => (this.platform === "win32" ? key.toUpperCase() : key) === CLAUDE_FEEDBACK_SURVEY_ENV);
  }

  /** The value a launch gives the survey variable when the seat's environment doesn't name it: the daemon's own, when
   *  OpenRig was started with it set (it arrives with the daemon's other Claude launch settings), else `1`. */
  private feedbackSurveyValue(): string {
    return readPlatformEnv(this.rendererEnv, CLAUDE_FEEDBACK_SURVEY_ENV, this.platform) ?? "1";
  }

  /** The survey default a classic launch adds as a command-scoped assignment, or nothing when the seat's environment
   *  names the variable, so the pane's value reaches Claude as before. A managed launch decides it in `command`. */
  async feedbackSurveyDefault(nodeId: string, session?: string | null): Promise<Record<string, string>> {
    const launchNames = Object.keys(this.sessionEnv).filter(key => this.sessionEnv[key] !== undefined);
    if (this.namesFeedbackSurvey(launchNames) || this.namesFeedbackSurvey(await this.seatEnvKeys(nodeId, session ?? undefined))) return {};
    return { [CLAUDE_FEEDBACK_SURVEY_ENV]: this.feedbackSurveyValue() };
  }

  private target(nodeId: string, runtime = "claude-code"): TargetSnapshot {
    const row = this.db.prepare(`SELECT n.id AS nodeId, n.runtime, n.cwd,
      b.id AS bindingId, b.tmux_session AS session, b.tmux_pane AS pane,
      (SELECT generation_uuid FROM occupant_tenures WHERE node_id=n.id
       ORDER BY generation_ordinal DESC LIMIT 1) AS generation
      FROM nodes n LEFT JOIN bindings b ON b.node_id=n.id WHERE n.id=?`).get(nodeId) as TargetSnapshot | undefined;
    if (row && row.runtime !== runtime) {
      throw new Error("Claude managed launch target disagrees with the current runtime; no input or selection changed.");
    }
    if (!row || !row.cwd || !path.isAbsolute(row.cwd)) {
      throw new NativePermissionSupportUnavailable("Claude managed launch context is unresolved: an absolute seat cwd and Claude node are required.");
    }
    return row;
  }

  /** The launch step that gives the seat's Claude its own subscription token (`rig provider switch --seat`), and the
   *  launch's warning when the file won't apply (checked without reading it); null for a seat without a reference.
   *  Launches without an explicit permission mode use it too, through the seat launch environment. */
  seatTokenLaunch(nodeId: string, opts: { removeOnFailure?: boolean; required?: boolean; ref?: ClaudeSeatTokenRef | null; accountHome?: string | null;
    /** The seat's session, for a launch that reads its token step's record once Claude has started (a resume). */
    recordFor?: string } = {}): ClaudeSeatTokenLaunch | null {
    const ref = opts.ref === undefined ? readClaudeSeatTokenRef(this.db, nodeId) : opts.ref;
    const required = opts.required || !!this.accountHome(nodeId);
    if (!ref) return null;
    const problem = claudeSeatTokenFileProblem(ref);
    if (ref.kind === "api-key") {
      if (problem) throw new Error(`Selected API-key file unavailable: ${problem}. No Claude process started.`);
      const row = this.db.prepare("SELECT cwd FROM nodes WHERE id = ?").get(nodeId) as { cwd: string | null } | undefined;
      if (!row?.cwd || !path.isAbsolute(row.cwd)) throw new Error("Selected API-key launch has no absolute working directory; no agent started.");
      const cwd = row.cwd;
      const root = projectRootForLocalSettings(cwd) ?? cwd;
      for (const file of new Set([path.join(this.configPaths(cwd, nodeId, opts.accountHome).configDir, "settings.json"),
        path.join(cwd, ".claude", "settings.json"), path.join(cwd, ".claude", "settings.local.json"), path.join(root, ".claude", "settings.local.json")])) {
        const found = settingsFileConflicts(file, "selected", undefined, { apiKey: true });
        if (found.conflicts.length || found.notChecked) throw new Error("Claude credential settings could override the selected API key or could not be checked; no Claude process started.");
      }
    }
    let record: LaunchAttempt | undefined, recordProblem: string | undefined;
    // A resume reports what its step actually did. Even a file unavailable now may be repaired before launch.
    if (opts.recordFor !== undefined && ref.kind !== "api-key") {
      try { record = newLaunchAttempt(opts.recordFor, this.launchResultRoot ?? launchResultRoot()); }
      catch (error) { recordProblem = `its launch record couldn't be made (${(error as Error).message})`; }
    }
    return { ref, step: claudeSeatTokenStep(ref, shellQuote, { removeOnFailure: opts.removeOnFailure, required, ...(record ? { record } : {}), platform: this.platform }),
      warnings: Object.freeze(problem && opts.recordFor === undefined ? [required ? "The selected account token is unusable; no agent will start."
        : this.tokenNotApplied(nodeId, ref, problem)] : []), ...(record ? { record } : {}), ...(recordProblem ? { recordProblem } : {}) };
  }

  /** Where launch records go; default is `state/launch-results` under the OpenRig home (tests). */
  launchResultRoot?: string;

  /** What a started launch's token step recorded, said as the launch's warnings: nothing when it applied the token, the
   *  fallback warning (recorded, as at any launch) when it didn't, and an unknown warning when no usable record says
   *  which. Read once Claude has started, so the step has run; the record is removed after it's read. */
  tokenLaunchWarnings(nodeId: string, token: ClaudeSeatTokenLaunch): string[] {
    if (token.ref.kind === "api-key") return [];
    if (!token.record) return [claudeSeatTokenUnknownNotice(token.ref, token.recordProblem ?? "this launch kept no record of it")];
    const read = readClaudeSeatTokenRecord(token.record, this.launchResultRoot ?? launchResultRoot());
    try { if (!("unknown" in read)) unlinkSync(token.record.file); } catch { /* a leftover record is harmless */ }
    if ("unknown" in read) return [claudeSeatTokenUnknownNotice(token.ref, read.unknown)];
    // A required token that couldn't be read stopped the launch: no agent started, so nothing started without its token.
    if ("aborted" in read) return [claudeSeatTokenAbortedNotice(token.ref)];
    return read.applied ? [] : [this.tokenNotApplied(nodeId, token.ref, claudeSeatTokenStartProblem(token.ref))];
  }

  /** The switch's credential-precedence check, said as a launch warning for a seat with its own token reference, such as a
   *  spec's `claude_token`: what Claude Code would use ahead of it. The launch goes ahead, so it's never a refusal. Only
   *  the settings files count: the token step unsets the outranking names in the launch environment before Claude starts.
   *  An account-home seat is skipped: its home is the selection, checked when it was made. So is an API-key reference,
   *  which Claude Code ranks above an apiKeyHelper and whose step scrubs the outranking names itself. */
  async tokenPrecedenceWarnings(nodeId: string, ref: ClaudeSeatTokenRef): Promise<string[]> {
    if (ref.kind === "api-key" || this.accountHome(nodeId)) return [];
    try {
      const found = await this.credentialPrecedence(nodeId, { settingsOnly: true });
      return found.conflicts.length ? [claudeSeatTokenOutrankedNotice(ref, found.conflicts)] : [];
    } catch (error) {
      return [`This seat's Claude subscription token (${ref.label}): what would take precedence over it couldn't be checked (${(error as Error).message}).`];
    }
  }

  /** Where a launch that didn't apply the seat's token is recorded (the daemon's event log); unset, it's only reported. */
  onTokenNotApplied?: (event: Extract<RigEvent, { type: "seat.claude_token_not_applied" }>) => void;
  /** The executable the seat's next launch reuses from its recorded start path (#4488; startup wires seatStartExecutable),
   *  with the script it runs when that's a Windows npm installation's entry under Node: a capability check that names no
   *  executable checks that one, so it answers for the Claude the launch will run. */
  seatStartExecutable?: (nodeId: string) => { executable: string; script?: string } | undefined;
  private seatStart(nodeId: string): { executable?: string; script?: string } {
    try { return this.seatStartExecutable?.(nodeId) ?? {}; } catch { return {}; }
  }
  /** The seat rig link's folder that every other seat launch puts first on its agent's PATH (startup wires
   *  SeatLaunchEnvironment.seatRigBin), made if it's missing; null when it can't be made. */
  seatRigBin?: () => string | null;
  /** The PATH Claude is given: the seat rig link's folder first, so the seat's `rig` is the daemon's own CLI, then the
   *  launch's PATH. Without a link the launch keeps its PATH, as a classic launch keeps its previous command. A folder
   *  whose path holds the PATH separator counts as no link: put first, it would read as two entries, neither the link's. */
  private launchPath(searchPath: string): string {
    if (!this.seatRigBin) return searchPath;
    let bin: string | null = null;
    try { bin = this.seatRigBin(); } catch { bin = null; }
    if (!bin || bin.includes(path.delimiter)) {
      console.warn("[claude managed launch] Seat rig link unavailable; the launch keeps its PATH.");
      return searchPath;
    }
    return `${bin}${path.delimiter}${searchPath}`;
  }

  /** A launch is starting Claude without the seat's own token: record it, and return what the launch reports. */
  tokenNotApplied(nodeId: string, ref: ClaudeSeatTokenRef, reason: string): string {
    try {
      const rig = this.db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id?: string } | undefined;
      this.onTokenNotApplied?.({ type: "seat.claude_token_not_applied", rigId: rig?.rig_id ?? "", nodeId, label: ref.label, tokenFile: ref.tokenFile, reason });
    } catch { /* recording is best-effort; the launch still starts and reports it */ }
    return claudeSeatTokenFallbackNotice(ref, reason);
  }

  /** What would outrank the seat's own subscription token at its next launch: names its launch environment carries, and
   *  the settings files it loads. When the token applies, the launch unsets those names for Claude's process, so a pane
   *  shell's own exports can't outrank it. With `storedLogin`, also a `CLAUDE_CODE_OAUTH_TOKEN` it would receive, which Claude
   *  uses ahead of the stored login; a pane shell's own exports can't be read then. Managed settings (a file, MDM or the
   *  server) aren't read; the restarted seat's /status is the evidence for those. With `settingsOnly`, the launch
   *  environment isn't read either. */
  async credentialPrecedence(nodeId: string, opts: { storedLogin?: boolean; apiKey?: boolean; settingsOnly?: boolean } = {}): Promise<CredentialPrecedence> {
    const target = this.target(nodeId);
    const cwd = target.cwd!;
    const conflicts: CredentialConflict[] = [];
    const instead: CredentialConflict[] = [];
    const names = opts.apiKey || opts.settingsOnly ? [] : opts.storedLogin ? [...OUTRANKING_TOKEN_ENV, "CLAUDE_CODE_OAUTH_TOKEN"] : OUTRANKING_TOKEN_ENV;
    const found = (name: string) => name === "CLAUDE_CODE_OAUTH_TOKEN" ? instead : conflicts;
    for (const name of names) {
      if (readPlatformEnv(this.sessionEnv, name, this.platform)) {
        found(name).push({ name, source: "the daemon's environment, which every managed Claude launch receives",
          remedy: `unset ${name} where the daemon starts, or take it out of recovery.provider_auth_env_allowlist; either reaches every seat` });
      }
    }
    const declared = await this.seatEnvKeys(nodeId, target.session ?? undefined);
    for (const name of names) {
      if (declared.includes(name)) {
        found(name).push({ name, source: "this seat's env: (member or rig) or a one-off launch name", remedy: `remove ${name} from this seat's env: in its rig spec` });
      }
    }
    const checked: string[] = opts.settingsOnly ? [] : [opts.storedLogin ? "the launch environment"
      : "the launch environment (a pane shell's own exports are unset for Claude's process when the token applies)"];
    const notChecked = ["managed settings (a managed-settings.json file, MDM or the server)",
      ...(opts.storedLogin ? ["the pane shell's own exports (its startup files), whose CLAUDE_CODE_OAUTH_TOKEN a seat on its default login keeps"] : [])];
    const root = projectRootForLocalSettings(cwd);
    const files: Array<[string, string]> = [
      [path.join(this.configPaths(cwd, nodeId).configDir, "settings.json"), "user"],
      [path.join(cwd, ".claude", "settings.json"), "project"],
      [path.join(root ?? cwd, ".claude", "settings.local.json"), "project local"],
      // Claude Code also reads a local file an earlier version left in the starting directory.
      ...(root && root !== path.resolve(cwd) ? [[path.join(cwd, ".claude", "settings.local.json"), "project local"] as [string, string]] : []),
    ];
    for (const [file, scope] of files) {
      const settings = settingsFileConflicts(file, scope, undefined, opts);
      conflicts.push(...settings.conflicts);
      if (opts.apiKey && settings.notChecked) conflicts.push({ name: "unreadable credential settings", source: `${scope} settings ${file}`, remedy: "make the settings readable and valid before switching" });
      instead.push(...(settings.instead ?? []));
      if (settings.checked) checked.push(settings.checked);
      if (settings.notChecked) notChecked.push(settings.notChecked);
    }
    return { conflicts, ...(instead.length ? { instead } : {}), checked, notChecked };
  }

  /** Bootstrap shares prepare's stored-node cwd when the binding omits it. */
  boundCwd(nodeId: string): string {
    return this.target(nodeId).cwd!;
  }

  /** Check again at launch: settings may have changed since the switch was committed. */
  assertAccountHome(nodeId: string, home: string, token?: ClaudeSeatTokenRef | null): void {
    const row = this.db.prepare("SELECT cwd FROM nodes WHERE id = ?").get(nodeId) as { cwd: string | null } | undefined;
    if (!row?.cwd) throw new Error("The selected account's working directory is unavailable; no agent started.");
    const selected = token === undefined ? readClaudeSeatTokenRef(this.db, nodeId) : token;
    const problem = isolatedClaudeAccountProblem(home, row.cwd, !!selected, selected?.kind === "api-key");
    if (problem) throw new Error(problem);
  }

  /** The native account-home mode, which excludes inherited provider credentials. */
  accountHome(nodeId: string): string | undefined {
    return seatAccountHome(this.db, nodeId, "claude-code");
  }

  /** The config dir a seat's Claude selects: its own home from its member or rig `env:`, else the daemon's. */
  private selectedConfigDir(nodeId: string | undefined, ignoreAccountHome = false): string | undefined {
    return effectiveRuntimeHome(this.db, nodeId, "claude-code", readPlatformEnv(this.sessionEnv, "CLAUDE_CONFIG_DIR", this.platform), ignoreAccountHome);
  }

  /** Bootstrap and the launched child must use the same native selection.
   * Unset config uses HOME/.claude.json; even an explicit default-looking
   * directory selects <configDir>/.claude.json instead (#154/#225).
   */
  configPaths(cwd: string, nodeId?: string, accountHome?: string | null): { configDir: string; statePath: string } {
    const HOME = readPlatformEnv(this.sessionEnv, "HOME", this.platform);
    const CLAUDE_CONFIG_DIR = accountHome ?? this.selectedConfigDir(nodeId, accountHome === null);
    if (!HOME || !path.isAbsolute(HOME)) throw new NativePermissionSupportUnavailable("Claude managed launch context is unresolved: absolute HOME is required.");
    const configDir = path.resolve(cwd, CLAUDE_CONFIG_DIR ?? path.join(HOME, ".claude"));
    return { configDir, statePath: path.join(CLAUDE_CONFIG_DIR === undefined ? HOME : configDir, ".claude.json") };
  }

  /** The state file under the seat's own or the daemon's non-empty CLAUDE_CONFIG_DIR, or undefined when neither
   * selects one. Classic bootstrap provisions it in addition to HOME/.claude.json. */
  selectedStatePath(cwd: string, nodeId?: string, accountHome?: string | null): string | undefined {
    const selected = accountHome ?? this.selectedConfigDir(nodeId, accountHome === null);
    // Clearing preserves even an explicitly empty baseline, just as the managed child does.
    return (accountHome === null ? selected !== undefined : !!selected) ? this.configPaths(cwd, nodeId, accountHome).statePath : undefined;
  }

  private context(cwd: string, nodeId: string, accountHome?: string | null, selectedExecutable?: string, selectedScript?: string, continuationConfigDir?: string | null) {
    const PATH = readPlatformEnv(this.sessionEnv, "PATH", this.platform), HOME = readPlatformEnv(this.sessionEnv, "HOME", this.platform);
    const CLAUDE_CONFIG_DIR = continuationConfigDir !== undefined ? continuationConfigDir ?? undefined : accountHome ?? this.selectedConfigDir(nodeId, accountHome === null);
    if (!PATH || !HOME || !path.isAbsolute(HOME)) throw new NativePermissionSupportUnavailable("Claude managed launch context is unresolved: managed PATH and absolute HOME are required.");
    // Relative/empty PATH entries are interpreted at the intended seat cwd,
    // including for /usr/bin/env shebangs inside the selected executable.
    const search = PATH.split(path.delimiter).map(p => path.resolve(cwd, this.platform === "win32" ? p.replace(/^"(.*)"$/, "$1") : p));
    const configDir = continuationConfigDir !== undefined ? path.resolve(cwd, CLAUDE_CONFIG_DIR ?? path.join(HOME!, ".claude")) : this.configPaths(cwd, nodeId, accountHome).configDir;
    const env: Record<string, string> = { PATH: search.join(path.delimiter), HOME };
    // Session storage needs a directory, but exporting the default changes
    // Claude's global config selection. Preserve an unset native selection.
    if (this.platform === "win32") {
      const pathExt = readPlatformEnv(this.sessionEnv, "PATHEXT", this.platform);
      if (pathExt !== undefined) env.PATHEXT = pathExt;
      for (const key of ["SYSTEMROOT", "WINDIR", "COMSPEC", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA"]) {
        const entry = Object.entries(process.env).find(([name]) => name.toUpperCase() === key);
        if (entry?.[1]) env[key] = entry[1];
      }
    }
    if (CLAUDE_CONFIG_DIR !== undefined) env.CLAUDE_CONFIG_DIR = configDir;
    if (claudeClassicRendererEnvPrefix(this.rendererEnv)) env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN = "1";
    let executable: string | undefined;
    let launcher: string | undefined;
    let prefix: string[] = [];
    if (selectedScript) {
      const script = this.platform === "win32" ? recognizedWindowsClaudeScript(selectedScript) : null;
      if (!selectedExecutable || !/^node\.(exe|com)$/i.test(path.basename(selectedExecutable)) || !script) {
        throw new Error("Claude managed continuation has no verified Node/script selection; no fallback was selected.");
      }
      prefix = [script];
    }
    const names = this.platform === "win32"
      ? (readPlatformEnv(this.sessionEnv, "PATHEXT", this.platform) ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map(ext => "claude" + ext.toLowerCase())
      : ["claude"];
    let candidates = selectedExecutable ? [selectedExecutable] : search.flatMap(dir => names.map(name => path.join(dir, name)));
    if (this.platform === "win32" && !selectedExecutable) {
      try {
        const launch = resolveWindowsProviderCommand("claude", env, cwd, this.platform);
        candidates = [launch.command]; prefix = launch.prefix;
      } catch { throw new NativePermissionSupportUnavailable("Claude managed launch executable is unavailable on the intended PATH; a native executable or recognized npm installation is required. No fallback was selected.", "the managed launch executable could not be found on the intended PATH"); }
    }
    for (const candidate of candidates) {
      if (!path.isAbsolute(candidate)) continue;
      try { accessSync(candidate, constants.X_OK); if (!statSync(candidate).isFile()) continue; }
      catch { continue; }
      // #3766: the launcher is the `claude` found on the PATH. A selected executable (a kept pane's running file, already
      // resolved) is no launcher: its installation's launcher, if known, comes with the launch from elsewhere.
      if (this.platform === "win32" && !selectedExecutable && !/\.(exe|com)$/i.test(candidate)) {
        throw new Error("Claude managed launch requires a native executable on the intended PATH; no batch fallback was selected.");
      }
      executable = realpathSync(candidate); launcher = selectedExecutable ? undefined : candidate; break;
    }
    if (!executable) throw new NativePermissionSupportUnavailable("Claude managed launch executable is unavailable on the intended PATH; no fallback was selected.", "the managed launch executable could not be found on the intended PATH");
    const identity = (file: string) => {
      const s = statSync(file);
      return [realpathSync(file), s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs];
    };
    return Object.freeze({ env: Object.freeze(env), configDir, executable, launcher, prefix: Object.freeze(prefix), executableIsScript: fileStartsWithShebang(executable),
      fileIdentity: Object.freeze(identity(executable)), scriptIdentity: prefix[0] ? Object.freeze(identity(prefix[0])) : null, cwdIdentity: Object.freeze(identity(cwd).slice(0, 3)) });
  }

  private async readPermissionModes(cwd: string, context: ReturnType<ClaudeManagedLaunch["context"]>): Promise<string[] | null> {
    const helpArgs = [...context.prefix, "--help"];
    const probe = this.platform === "win32" ? prepareWindowsJobProcess(context.executable, helpArgs, { cwd, env: context.env }) : undefined;
    let help: string;
    try {
      help = await new Promise<string>((resolve, reject) => {
        execFile(probe?.file ?? context.executable, probe?.args ?? helpArgs,
          { cwd, env: context.env, ...probe?.options, encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024,
            ...(probe ? { killSignal: "SIGKILL" as const } : {}) },
          (error, stdout) => error ? reject(new NativePermissionSupportUnavailable("Claude managed capability query failed; no fallback was selected.", "the installed harness help could not be read")) : resolve(stdout));
      });
    } finally { probe?.dispose(); }
    return parseClaudePermissionModes(help);
  }

  /** A switch preview can query the successor's capabilities before a staging pane exists. */
  async runtimeSwitchPermissionModes(nodeId: string, fromRuntime: string, accountHome?: string | null): Promise<string[] | null> {
    const before = this.target(nodeId, fromRuntime);
    const cwd = before.cwd!;
    // Read again for the recheck, so a start path that changed during the query isn't compared with itself.
    const context = () => {
      const start = this.seatStart(nodeId);
      return this.context(cwd, nodeId, accountHome === undefined ? this.accountHome(nodeId) : accountHome, start.executable, start.script);
    };
    const launch = context();
    const modes = await this.readPermissionModes(cwd, launch);
    if (JSON.stringify(this.target(nodeId, fromRuntime)) !== JSON.stringify(before)
      || JSON.stringify(context()) !== JSON.stringify(launch)) return null;
    return modes;
  }

  async prepare(request: ClaudeLaunchTarget, mode: string): Promise<{
    assertCurrent: () => void; command: (args: readonly string[], launchEnv?: Readonly<Record<string, string>>) => string; configDir: string; executable: string; launcher?: string; executableIsScript: boolean; selectedScript?: string;
    /** Launch notes for the person, such as a seat token that won't apply. */
    warnings: readonly string[];
    /** The seat's own token step, when it has a reference: a resume reads its record once Claude has started. */
    seatToken?: ClaudeSeatTokenLaunch;
  }> {
    const target = Object.freeze({ ...request,
      ...(request.runtimeSwitch ? { runtimeSwitch: Object.freeze({ ...request.runtimeSwitch }) } : {}),
      ...(request.claudeForkFrom ? { claudeForkFrom: Object.freeze({ ...request.claudeForkFrom }) } : {}) });
    const switching = target.runtimeSwitch;
    const forking = target.claudeForkFrom;
    const before = this.target(target.nodeId, switching?.fromRuntime);
    const cwd = before.cwd!;
    if (target.session !== undefined && (!before.pane || !before.generation)) {
      throw new NativePermissionSupportUnavailable("Claude managed launch context is unresolved: a bound pane and current occupant are required.");
    }
    const predecessor = switching ?? forking;
    const mayStage = switching ? !forking && (switching.fromRuntime !== "claude-code" || target.accountHome !== undefined)
      : !!forking && target.accountHome === undefined;
    // The seat's current occupant stays bound exactly, and the successor is elsewhere.
    const staged = mayStage && !!predecessor && predecessor.session === before.session
      && predecessor.pane === before.pane && predecessor.generation === before.generation
      && !!target.session && target.session !== before.session && !!target.pane && target.pane !== before.pane
      && !!target.generation && target.generation !== before.generation;
    if ((target.cwd !== undefined && target.cwd !== cwd) || (predecessor && !staged)
      || (!staged && target.session !== undefined && target.session !== before.session)
      || (!staged && target.pane != null && target.pane !== before.pane)) {
      throw new Error("Claude managed launch target disagrees with the current binding; no input or selection changed.");
    }
    const accountHome = target.accountHome !== undefined ? target.accountHome : seatAccountHome(this.db, target.nodeId, "claude-code");
    if (accountHome) this.assertAccountHome(target.nodeId, accountHome, target.accountHome ? target.accountToken ?? null : undefined);
    const credentialKeys: readonly string[] = accountHome ? ACCOUNT_HOME_PROVIDER_ENV : [];
    const isCredentialKey = (key: string) => credentialKeys.includes(this.platform === "win32" ? key.toUpperCase() : key);
    // A target that names no executable (a permission-mode check) gets the one the seat's next launch runs, with its
    // script; it's read again for the recheck, so a start path that changed meanwhile isn't compared with itself.
    const selection = () => target.executable || target.script ? { executable: target.executable, script: target.script } : this.seatStart(target.nodeId);
    const launchContext = () => {
      const { executable, script } = selection();
      return this.context(cwd, target.nodeId, accountHome, executable, script, target.continuationConfigDir);
    };
    const context = launchContext();
    // Resolved as the classic launch and preflight do (daemon PATH and daemon cwd). A missing or invalid wrapper refuses the launch; there is no unwrapped fallback.
    let wrapper: string[] = [];
    if (target.launchWrapper?.length) {
      try { wrapper = resolveLaunchWrapperArgv(target.launchWrapper, readPlatformEnv(this.sessionEnv, "PATH", this.platform) ?? "", process.cwd(), this.platform); }
      catch { throw new Error("launch_wrapper unavailable; no agent started."); }
    }
    // This is the existing managed session channel, not arbitrary shell variables.
    // Filter out the explicit capability environment and overwrite launch identity.
    const nativeName = (key: string) => this.platform === "win32" ? key.toUpperCase() : key;
    const inheritedKeys = () => Object.keys(this.sessionEnv).filter(key => this.sessionEnv[key] !== undefined
      && !MANAGED_LAUNCH_KEYS.includes(nativeName(key)) && !(this.platform === "win32" && nativeName(key) === "PATHEXT") && !isCredentialKey(key));
    const inherited = inheritedKeys();
    if (inherited.some(key => this.platform === "win32"
      ? !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && nativeName(key) !== "PROGRAMFILES(X86)"
      : !/^[A-Z_][A-Z0-9_]*$/.test(key))) throw new Error("Invalid managed environment key.");
    const assertCurrent = () => {
      if (accountHome) this.assertAccountHome(target.nodeId, accountHome, target.accountHome ? target.accountToken ?? null : undefined);
      if (JSON.stringify(this.target(target.nodeId, switching?.fromRuntime)) !== JSON.stringify(before)
        || JSON.stringify(launchContext()) !== JSON.stringify(context)
        || JSON.stringify(inheritedKeys()) !== JSON.stringify(inherited)) {
        throw new Error("Claude managed launch context changed during capability discovery/input; retry explicitly.");
      }
    };
    const modes = await this.readPermissionModes(cwd, context);
    assertCurrent();
    validateNativePermissionSelection("claude-code", mode, modes);
    // What Claude is given differs from the context only in PATH: the seat rig link's folder first. Claude's executable, a
    // wrapper and the capability query above were resolved on the context's PATH, and that stays what assertCurrent compares.
    const childEnv: Record<string, string> = { ...context.env, PATH: this.launchPath(context.env.PATH!) };
    const generation = target.generation ?? before.generation;
    // #3328: the launch dir is the absolute folder this command cds into before Claude starts, whatever the pane holds.
    const identity: Record<string, string> = { OPENRIG_NODE_ID: target.nodeId, OPENRIG_RUNTIME: "claude-code",
      ...(before.session ? { OPENRIG_SESSION_NAME: before.session } : {}),
      ...(generation ? { OPENRIG_OCCUPANT_GENERATION: generation } : {}),
      ...launchDirEnv(cwd) };
    const sideload = target.claudeSideload !== false;
    const seatKeys = (await this.seatEnvKeys(target.nodeId, before.session ?? undefined, sideload)).filter(key => !isCredentialKey(key));
    const publicEnv = publicSeatEnvironment(this.sessionEnv, this.platform);
    const assignments = Object.entries({ ...childEnv, ...publicEnv, ...identity }).map(([key, value]) => `export ${shellQuote(`${key}=${value}`)}`);
    const forwarded = inherited.filter(key => !(key in identity) && !(key in publicEnv)).map(key => `export ${key}="\${${key}-}"`);
    // A declared name is forwarded only when the pane shell has it set, so a one-off name recorded on
    // the session never reaches a successor pane that was not given it. Set-but-empty stays empty.
    const seatForwarded = seatKeys.filter(key => !inherited.includes(key) && !(key in identity) && !(key in publicEnv))
      .map(key => `if [ "\${${key}+set}" ]; then export ${key}; fi`);
    // A seat that loads the openrig-core plugin has its launch project in its pane (OPENRIG_SEAT_PROJECT_DIR): the plugin's
    // hooks use it to tell the seat from a Claude started elsewhere inside it. Forwarded by name; the pane supplies the value.
    const loadsCorePlugin = seatCorePluginDir({ id: target.nodeId, runtime: "claude-code" }, this.db, sideload, undefined, this.pluginsDir) !== undefined;
    const projectForwarded = loadsCorePlugin ? [SEAT_PROJECT_DIR_ENV, SEAT_NODE_ENV]
      .map(key => `if [ "\${${key}+set}" ]; then export ${key}; fi`) : [];
    // Expand in the target pane shell, whose terminal can differ from the daemon.
    // Empty and absent values remain absent after the reset. TERM_PROGRAM is how Claude tells it runs
    // inside tmux; without it Claude never asks tmux for extended keys, and Shift+Enter reaches it
    // as a plain Enter. TMUX is left out on purpose: a bare `tmux` follows $TMUX ahead of
    // TMUX_TMPDIR, so tools the seat runs (and any daemon it starts) would follow the seat's own tmux server.
    const terminalKeys = [...PANE_TERMINAL_KEYS, ...PANE_SESSION_KEYS, ...SEAT_PROXY_CA_ENV_VARS];
    const selectedKeys = [...Object.keys(context.env), ...Object.keys(publicEnv), ...Object.keys(identity), ...inherited,
      ...seatKeys, ...(loadsCorePlugin ? [SEAT_PROJECT_DIR_ENV, SEAT_NODE_ENV] : [])];
    const otherwise = (key: string) => selectedKeys.includes(key) ? "" : ` else unset ${key};`;
    const terminal = terminalKeys.map(key => `if [ -n "\${${key}-}" ]; then export ${key};${otherwise(key)} fi`);
    terminal.push(`if [ -n "$${WAYLAND_DISPLAY_VAR}" ]; then export WAYLAND_DISPLAY="$${WAYLAND_DISPLAY_VAR}";${otherwise("WAYLAND_DISPLAY")} fi`);
    // The runtime directory reaches Claude when the pane has OpenRig's pair (the directory and the bus address that can't
    // connect), or beside the seat's own declared bus address. A pane's own runtime directory or bus address, from a shell
    // profile or tmux's update-environment, stays out as before. Declared names are forwarded above as they are.
    const ownBus = selectedKeys.includes("DBUS_SESSION_BUS_ADDRESS");
    const openRigBus = `[ "\${DBUS_SESSION_BUS_ADDRESS-}" = ${shellQuote(NO_SESSION_BUS)} ]`;
    const runtimeDir = [
      ...(selectedKeys.includes("XDG_RUNTIME_DIR") ? [] : [`if [ -n "\${XDG_RUNTIME_DIR-}" ] && `
        + `${ownBus ? '[ -n "${DBUS_SESSION_BUS_ADDRESS-}" ]' : openRigBus}; then export XDG_RUNTIME_DIR; else unset XDG_RUNTIME_DIR; fi`]),
      ...(ownBus ? [] : [`if ${openRigBus}; then export DBUS_SESSION_BUS_ADDRESS; else unset DBUS_SESSION_BUS_ADDRESS; fi`]),
    ];
    // A seat's own subscription token (rig provider switch --seat) is read from its file as Claude starts, after the
    // removals are worked out, so the value never passes through OpenRig. The reduction keeps the name the step sets; when the
    // file can't be read, Claude still starts, and a token the reduction would have removed is removed by the step instead.
    const tokenKept = selectedKeys.includes("CLAUDE_CODE_OAUTH_TOKEN");
    const token = this.seatTokenLaunch(target.nodeId, { removeOnFailure: !tokenKept, accountHome: target.accountHome,
      ...(target.recordToken && target.session ? { recordFor: target.session } : {}),
      ...(target.accountHome !== undefined ? { ref: target.accountHome === null ? target.accountToken : target.accountToken ?? null, required: !!target.accountHome } : {}) });
    const tokenStep = token ? `${token.step} && ` : "";
    // A seat on its default login (no account home, no token of its own) keeps a CLAUDE_CODE_OAUTH_TOKEN its pane shell
    // exports (for example from `claude setup-token` in its startup files), as a launch without an explicit permission mode
    // does: that token is the login the seat had before it chose Manual or Auto. An account home or a seat token still
    // decides the login, so neither keeps it.
    const paneLogin = !accountHome && !token ? ["CLAUDE_CODE_OAUTH_TOKEN"] : [];
    const warnings = Object.freeze([...(token?.warnings ?? []), ...(token ? await this.tokenPrecedenceWarnings(target.nodeId, token.ref) : [])]);
    return Object.freeze({ assertCurrent, warnings, ...(token ? { seatToken: token } : {}), configDir: context.configDir, executable: context.executable, ...(context.launcher ? { launcher: context.launcher } : {}), executableIsScript: context.executableIsScript, selectedScript: context.prefix[0], command: (args: readonly string[], launchEnv: Readonly<Record<string, string>> = {}) => {
      assertCurrent();
      if (token?.ref.kind === "api-key") this.seatTokenLaunch(target.nodeId, { ref: token.ref, accountHome: target.accountHome });
      if (this.platform === "win32") {
        const boundNames = new Set([...Object.keys(identity), ...Object.keys(publicEnv), "PATHEXT"].map(nativeName));
        const forwardedNames = [...inherited, ...seatKeys.filter(key => !inherited.includes(key))]
          .filter(key => !boundNames.has(nativeName(key)));
        const terminalNames = [...PANE_TERMINAL_KEYS, "EDITOR", "VISUAL", ...SEAT_PROXY_CA_ENV_VARS];
        const allowedLaunchEnv = Object.fromEntries(Object.entries(launchEnv).filter(([key]) => !isCredentialKey(key)));
        // The survey default, for a seat whose environment doesn't name it (CLAUDE_FEEDBACK_SURVEY_ENV).
        const survey: Record<string, string> = this.namesFeedbackSurvey([...selectedKeys, ...Object.keys(allowedLaunchEnv)]) ? {} : { [CLAUDE_FEEDBACK_SURVEY_ENV]: this.feedbackSurveyValue() };
        return renderWindowsManagedLaunch(wrapper[0] ?? context.executable, [...(wrapper.length ? [...wrapper.slice(1), context.executable] : []), ...context.prefix, ...args], cwd, { ...childEnv, ...publicEnv, ...identity, ...survey, ...allowedLaunchEnv }, [...forwardedNames, ...terminalNames, ...(loadsCorePlugin ? [SEAT_PROJECT_DIR_ENV, SEAT_NODE_ENV] : [])], token?.step, terminalNames,
          // A terminal, proxy or CA name the seat selected stays even when empty, as `otherwise` keeps it on POSIX.
          selectedKeys);
      }
      const launch = Object.entries(launchEnv).filter(([key]) => !credentialKeys.includes(key)).map(([key, value]) => `export ${shellQuote(`${key}=${value}`)}`);
      // The survey default (CLAUDE_FEEDBACK_SURVEY_ENV): a name this launch already forwards keeps its own value.
      const survey = this.namesFeedbackSurvey([...selectedKeys, ...Object.keys(launchEnv).filter(key => !credentialKeys.includes(key))])
        ? [] : [CLAUDE_FEEDBACK_SURVEY_ENV];
      launch.push(...survey.map(key => `export ${shellQuote(`${key}=${this.feedbackSurveyValue()}`)}`));
      const keep = [...selectedKeys, ...survey, ...terminalKeys, "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
        ...Object.keys(launchEnv).filter(key => !credentialKeys.includes(key)), ...(token ? [token.ref.kind === "api-key" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"] : []),
        ...paneLogin];
      // env -0 keeps multiline values out of the name parser. The existing daemon's Node reads
      // that pipe with an empty environment (no pane NODE_OPTIONS); only removal names reach argv.
      const removalArgs = `const data=require("node:fs").readFileSync(0,"utf8"); if(!data.endsWith("\\0"))process.exit(1); `
        + `const keep=new Set(${JSON.stringify(keep)}); const quote=${shellQuote.toString()}; `
        + `process.stdout.write("set -- "+data.split("\\0").filter(s=>s.includes("=")).map(s=>s.slice(0,s.indexOf("="))).filter(k=>!keep.has(k)).flatMap(k=>["-u",quote(k)]).join(" "));`;
      const clear = `__openrig_remove=$(/usr/bin/env -0 | /usr/bin/env -i ${shellQuote(process.execPath)} -e ${shellQuote(removalArgs)}) && eval "$__openrig_remove"`;
      return `${WAYLAND_DISPLAY_ASSIGNMENT}; cd ${shellQuote(cwd)} && {
${[...assignments, ...forwarded, ...seatForwarded, ...projectForwarded, ...terminal, ...runtimeDir, ...launch].join("\n")}
${clear} && ${tokenStep}exec /usr/bin/env "$@" ${[...wrapper.map(shellQuote), shellQuote(context.executable), ...args.map(shellQuote)].join(" ")}
}`;
    } });
  }
}
