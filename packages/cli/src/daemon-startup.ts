import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DAEMON_LISTEN_FAILED_EXIT_CODE, DAEMON_STATE_BY_LAUNCHER_ENV, DAEMON_SUPERVISOR_ENV } from "@openrig/daemon/daemon-shutdown";
import { homeInstanceId } from "@openrig/daemon/home-instance-id";
import { shellWord } from "./cross-host-executor.js";
import { DAEMON_ENV_FROM_OPTIONS } from "./daemon-lifecycle.js";
import { parentSessionEnvKeys } from "@openrig/daemon/tmux-server-start";

// Whether OpenRig starts at login on this machine: the launchd agent (macOS) or systemd user unit (Linux) that runs this
// install's daemon entry for this home, read for `rig daemon status`, and the files `rig daemon startup --print` prints
// and `rig daemon startup on` writes (daemon-startup-control.ts does the writing and loading). Nothing here writes to
// the OS. A probe that fails, or answers in a way this can't read, reads as unknown, never as "not set up": launchctl
// print's output is not an API, and a user manager that can't be reached says nothing either way.

export type StartupManager = "launchd" | "systemd";
export type StartupVerdict = "yes" | "no" | "unknown";

/** The per-home id in the agent's label and the unit's name: the daemon's own instance id for this home (homeInstanceId,
 *  sha256 of the resolved OPENRIG_HOME, 12 hex characters). Two homes on one machine get two registrations. */
export function startupInstanceId(home: string): string {
  return homeInstanceId(home);
}

export function startupNames(home: string): { label: string; unit: string } {
  const id = startupInstanceId(home);
  return { label: `dev.openrig.daemon.${id}`, unit: `openrig-daemon-${id}.service` };
}

/** The fixed names the getting-started samples used before `rig daemon startup --print`; status reads them too, so an
 *  agent or unit installed by hand from those samples isn't reported as missing. */
export const EARLIER_STARTUP_NAMES = { label: "local.openrig.daemon", unit: "openrig-daemon.service" } as const;

/** What `rig daemon start` would run for this home, and the part of its environment a login registration carries. */
export interface StartupInstall {
  /** process.execPath: the node `rig daemon start` runs the daemon with. */
  node: string;
  /** The daemon entry inside this CLI (getDaemonPath()/dist/index.js). */
  entry: string;
  /** The resolved OPENRIG_HOME. */
  home: string;
  /** OPENRIG_HOME/daemon.log, which `rig daemon logs` reads. */
  logFile: string;
  /** The port and database `rig daemon start` would give the daemon (daemon.port, db.path). */
  port: string;
  db: string;
  /** The carried environment, in the order it is written. */
  env: Array<[string, string]>;
  /** Names, never values, of the secret-looking ones among `notCarried`. */
  secretsLeftOut: string[];
  /** Names, never values, of every variable a hand start would give the daemon (buildDaemonEnv's environment, after its own
   *  scrub) that the file doesn't carry. */
  notCarried: string[];
  /** The rest of what `rig daemon start` gives its child, by name: what `rig daemon startup on` records in the private
   *  environment file, secrets included. Never printed. */
  privateEnv: Array<[string, string]>;
  /** What neither file carries, and why: this terminal's, this login's or this shell's own state, the seat or agent
   *  session this command runs in, or a name or value the file can't hold. Names only. */
  leftOut: Array<{ name: string; why: string }>;
}

// What `rig daemon start` sets from this home's config and its flags, as buildDaemonEnv names them: the daemon entry reads
// these from its environment, not the config file.
// Not two of them: --no-kernel and --allow-db-conflict are one start's choices, and a daemon the manager starts at login
// and after a crash boots its kernel and checks its database as a plain rig daemon start does. A shell that exports
// either gets it named as left out, never carried silently into a login registration.
const ONE_START = new Set<string>(["OPENRIG_NO_KERNEL", "OPENRIG_ALLOW_DB_CONFLICT"]);
const FROM_START: readonly string[] = DAEMON_ENV_FROM_OPTIONS.filter((name) => !ONE_START.has(name));
// Carried from this shell when set: where programs are found (the kernel's sign-in probe runs `claude` and `codex` from the
// daemon's PATH, and a login agent's own PATH is minimal), where the agents keep their sign-ins, which tmux server holds the
// seats, and the locale the seats' terminals start with.
const CARRIED = ["PATH", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "TMUX_TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"];
// A name that looks like a secret's: …TOKEN, …KEY (API_KEY, AWS_SECRET_ACCESS_KEY), …SECRET, …PASSWORD, …CREDENTIALS.
export const SECRET_NAME = /(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIALS)$/;

// What `rig daemon startup on` leaves out of the environment it records: state that belongs to the terminal, login or
// shell this command runs in, which is wrong once that terminal or login is gone. The OS manager gives the daemon its own
// where it has one (its XDG_RUNTIME_DIR and session bus under systemd; SSH_AUTH_SOCK where the desktop or the user
// manager sets one). TMUX_TMPDIR is kept on purpose, and so is TMUX's socket (tmuxRecorded): with terminal.tmux_server at
// its default, inherit, they say which tmux server holds the seats.
const TERMINAL = new Set(["TMUX_PANE", "STY", "WINDOW", "TERM", "TERM_SESSION_ID", "WINDOWID", "COLUMNS", "LINES",
  "ITERM_SESSION_ID", "ITERM_PROFILE", "LC_TERMINAL", "LC_TERMINAL_VERSION", "VTE_VERSION", "WT_SESSION", "WT_PROFILE_ID"]);
const TERMINAL_PREFIXES = ["KITTY_", "WEZTERM_", "ALACRITTY_", "KONSOLE_", "GNOME_TERMINAL_", "TERMINATOR_", "VSCODE_", "ZELLIJ"];
const LOGIN = new Set(["SSH_AUTH_SOCK", "SSH_AGENT_PID", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "DISPLAY", "WAYLAND_DISPLAY",
  "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_SESSION_ID", "XDG_SESSION_TYPE", "XDG_SESSION_CLASS",
  "XDG_SESSION_DESKTOP", "XDG_SEAT", "XDG_VTNR", "SECURITYSESSIONID", "LaunchInstanceID"]);
// The shell's own variables; a few are read-only in a POSIX shell, and the launchd agent's file is read by one.
const SHELL_STATE = new Set(["PWD", "OLDPWD", "SHLVL", "_", "IFS", "SHELLOPTS", "BASHOPTS", "BASH_VERSINFO", "EUID", "UID", "PPID"]);
// What a service manager sets for the process it starts; the daemon's manager sets its own.
const SERVICE = new Set(["MANAGERPID", "INVOCATION_ID", "JOURNAL_STREAM", "SYSTEMD_EXEC_PID", "NOTIFY_SOCKET", "LISTEN_PID",
  "LISTEN_FDS", "LISTEN_FDNAMES", "WATCHDOG_PID", "WATCHDOG_USEC", "XPC_SERVICE_NAME", "XPC_FLAGS"]);
// The seat this command runs in, when an agent runs it: the daemon gives each seat its own.
const SEAT = new Set(["OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "OPENRIG_OCCUPANT_GENERATION", "OPENRIG_RUNTIME",
  "OPENRIG_AGENT_LOGICAL_ID", "OPENRIG_SEAT_LAUNCH_DIR", "OPENRIG_SEAT_ENV_KEYS", "OPENRIG_PERMISSION_POLICY"]);
// Markers that belong to one start, never to a registration: the supervised entry publishes its own daemon.json.
const MARKERS = new Set([DAEMON_STATE_BY_LAUNCHER_ENV, DAEMON_SUPERVISOR_ENV]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// What systemd's environment-file reader refuses anywhere in the file (systemd.exec, EnvironmentFile=): U+FEFF and the
// Unicode noncharacters. A file holding one is read as invalid as a whole, so such a value is left out by name instead.
const FILE_REFUSES = /[\uFEFF\p{Noncharacter_Code_Point}]/u;

/** TMUX as `rig daemon startup on` records it: the tmux server's socket only, without the client's pid and session index
 *  after it. Under terminal.tmux_server inherit the daemon takes the seats' server from it (tmux-server.ts), so a daemon the
 *  manager starts finds the seats a daemon started from this terminal put on that server. */
export function tmuxRecorded(value: string): string {
  return value.replace(/,\d+,\d+$/, "");
}

function leftOutBecause(name: string, value: string, parentSession: ReadonlySet<string>): string | undefined {
  if (ONE_START.has(name)) return "one start's choice, from rig daemon start --no-kernel or --allow-db-conflict, never a login registration's";
  if (TERMINAL.has(name) || TERMINAL_PREFIXES.some((prefix) => name.startsWith(prefix))) return "the terminal this command runs in";
  if (LOGIN.has(name)) return "this login";
  if (SHELL_STATE.has(name)) return "this shell";
  if (SERVICE.has(name)) return "the service manager that started this shell";
  if (SEAT.has(name)) return "the seat this command runs in";
  if (parentSession.has(name)) return "the agent session this command runs in (the daemon drops it at start too)";
  if (!ENV_NAME.test(name)) return "not a name the manager can carry";
  if (FILE_REFUSES.test(value)) return "a value the environment file can't hold";
  return undefined;
}

/** The install from what `rig daemon start` would spawn (`daemonEnv`, from buildDaemonEnv with that start's options). `env`
 *  is a deliberate subset of that environment, never a launcher's marker (the supervised entry publishes its own
 *  daemon.json) and never a secret: it goes in the unit or agent, which is printed. `privateEnv` is the rest, which
 *  `rig daemon startup on` records in a private file, less what `leftOut` names. */
export function startupInstall(input: { daemonEnv: Record<string, string>; node: string; entry: string; home: string; platform?: NodeJS.Platform }): StartupInstall {
  const home = path.resolve(input.home);
  const env: Array<[string, string]> = [["OPENRIG_HOME", home]];
  for (const key of [...FROM_START, ...CARRIED]) {
    const value = input.daemonEnv[key];
    if (value !== undefined && value !== "") env.push([key, value]);
  }
  const written = new Set(env.map(([key]) => key));
  const notCarried = Object.keys(input.daemonEnv).filter((key) => !written.has(key) && key !== DAEMON_STATE_BY_LAUNCHER_ENV).sort();
  const parentSession = new Set(parentSessionEnvKeys(input.daemonEnv, input.platform ?? process.platform));
  const privateEnv: Array<[string, string]> = [];
  const leftOut: Array<{ name: string; why: string }> = [];
  for (const [name, value] of Object.entries(input.daemonEnv).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    // A name the unit or agent sets, or set empty there (left out of it, as the daemon reads empty as unset), and one
    // start's markers.
    if (written.has(name) || [...FROM_START, ...CARRIED].includes(name) || MARKERS.has(name)) continue;
    const why = leftOutBecause(name, value, parentSession);
    if (why) leftOut.push({ name, why });
    else privateEnv.push([name, name === "TMUX" ? tmuxRecorded(value) : value]);
  }
  return {
    node: input.node, entry: input.entry, home, logFile: path.join(home, "daemon.log"),
    port: input.daemonEnv["OPENRIG_PORT"] ?? "7433", db: input.daemonEnv["OPENRIG_DB"] ?? path.join(home, "openrig.sqlite"),
    env,
    secretsLeftOut: notCarried.filter((key) => SECRET_NAME.test(key)),
    notCarried,
    privateEnv,
    leftOut,
  };
}

// ── The private environment file ─────────────────────────────────────────────────────────────────────────────────────

/** Where `rig daemon startup on` records the rest of this shell's environment for this home's daemon: beside its log, mode
 *  0600, since it can hold secrets. The systemd unit names it in EnvironmentFile=; the launchd agent's /bin/sh reads it
 *  before it runs node (LAUNCHD_ENVIRONMENT_WRAPPER). */
export function startupEnvironmentFile(home: string): string {
  return path.join(path.resolve(home), "daemon-startup.env");
}

const ENVIRONMENT_FILE_HEADER = "# The environment rig daemon startup on recorded for this home's daemon";

/** One assignment per variable, `NAME="value"`, with \ " ` and $ each written after a backslash. It reads back exactly both
 *  as a systemd environment file (a double-quoted value takes a POSIX shell's double-quote escapes, newlines included, with no
 *  expansion) and as a POSIX shell script, which is how the launchd agent reads it (the escaped $ and ` expand nothing).
 *  Not single quotes: systemd 259 doesn't join quoted pieces, so a single quote written '\'' doesn't read back there. */
export function renderEnvironmentFile(env: Array<[string, string]>, recordedAt: string): string {
  return [`${ENVIRONMENT_FILE_HEADER}, at ${recordedAt}. It can hold secrets: keep it private (0600). Run rig daemon startup on again to record a new one.`,
    ...environmentFileBody(env), ""].join("\n");
}

function environmentFileBody(env: Array<[string, string]>): string[] {
  return env.map(([name, value]) => `${name}="${value.replace(/[\\"`$]/g, "\\$&")}"`);
}

/** Whether a file this module wrote holds exactly `env` (the header's time aside). */
export function environmentFileHolds(text: string, env: Array<[string, string]>): boolean {
  const lines = text.split("\n");
  return lines[0]?.startsWith(ENVIRONMENT_FILE_HEADER) === true && lines.slice(1).join("\n") === [...environmentFileBody(env), ""].join("\n");
}

/** Reads back a file renderEnvironmentFile wrote: the variables, and when it was recorded. Anything else in it (an edit by
 *  hand in another form) makes it unread, never a guess. */
export function readEnvironmentFile(text: string): { env: Map<string, string>; recordedAt?: string } | { unread: string } {
  const env = new Map<string, string>();
  const header = text.split("\n", 1)[0] ?? "";
  if (!header.startsWith(ENVIRONMENT_FILE_HEADER)) return { unread: "it isn't a file rig daemon startup on wrote" };
  const recordedAt = header.match(/, at (\S+?)\.(?: |$)/)?.[1];
  let i = header.length + 1;
  while (i < text.length) {
    if (text[i] === "\n") { i++; continue; }
    const name = text.slice(i).match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1];
    if (!name) return { unread: `line ${text.slice(0, i).split("\n").length} isn't NAME="value"` };
    i += name.length + 1;
    if (text[i] !== '"') return { unread: `${name}'s value isn't written the way rig daemon startup on writes it` };
    let value = "";
    for (i++; ; i++) {
      if (i >= text.length) return { unread: `${name}'s value has no closing quote` };
      const char = text[i]!;
      if (char === '"') { i++; break; }
      // The escapes it writes; any other backslash is itself, as in a shell's double quotes.
      if (char === "\\" && i + 1 < text.length && "\\\"`$".includes(text[i + 1]!)) value += text[++i]!;
      else value += char;
    }
    if (i < text.length && text[i] !== "\n") return { unread: `${name}'s value isn't written the way rig daemon startup on writes it` };
    env.set(name, value);
  }
  return { env, ...(recordedAt ? { recordedAt } : {}) };
}

/** The launchd agent's program when `rig daemon startup on` wrote it: /bin/sh reads the private environment file ($0)
 *  into its environment, then execs node with the daemon entry ("$@"), so launchd's job is node itself: the same PID,
 *  SIGTERM and exit status as without it. A missing file is said in the daemon's log, and the daemon starts without it. */
export const LAUNCHD_ENVIRONMENT_WRAPPER = 'if [ -f "$0" ]; then set -a; . "$0"; set +a; else echo "[openrig] $0 is missing, so the daemon starts without the environment rig daemon startup on recorded. Run rig daemon startup on again to record it." >&2; fi; exec "$@"';

function refuseControlCharacters(install: StartupInstall, what: string): void {
  const values: Array<[string, string]> = [["node", install.node], ["the daemon entry", install.entry], ["OPENRIG_HOME", install.home], ...install.env];
  for (const [name, value] of values) {
    if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${name} holds a control character, which a ${what} can't carry. Fix it, then print the file again.`);
  }
}

/** One word of a systemd command line (systemd.syntax, systemd.service "Command lines"): % and $ are doubled, and a word
 *  with anything outside a plain path's characters is double-quoted with C escapes. */
function systemdWord(word: string): string {
  const escaped = word.replace(/%/g, "%%").replace(/\$/g, "$$$$");
  if (/^[A-Za-z0-9_@%$+=:,./-]+$/.test(escaped)) return escaped;
  return `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** An Environment= assignment: quoted, with C escapes, and % doubled (specifiers expand there; $ has no meaning). */
function systemdEnvironment(key: string, value: string): string {
  return `Environment="${key}=${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

/** The systemd user unit for this install. KillMode=mixed: a stop sends SIGTERM to the daemon alone, as `rig daemon stop`
 *  does, so its own shutdown stops Studio and the terminal-server client; systemd then ends whatever is left in the unit.
 *  Seats keep running because the daemon starts their tmux server in a systemd user scope of its own, outside the unit. */
export function renderSystemdUnit(install: StartupInstall, unit: string, opts: { environmentFile?: string } = {}): string {
  refuseControlCharacters(install, "systemd unit");
  const percent = (value: string) => value.replace(/%/g, "%%");
  return [
    `# The OpenRig daemon for OPENRIG_HOME=${install.home}, from: rig daemon startup ${opts.environmentFile ? "on" : "--print"}`,
    "[Unit]",
    `Description=OpenRig daemon for ${percent(install.home)}`,
    "",
    "[Service]",
    "Type=exec",
    `ExecStart=${systemdWord(install.node)} ${systemdWord(install.entry)}`,
    ...install.env.map(([key, value]) => systemdEnvironment(key, value)),
    ...(opts.environmentFile ? [
      "# The rest of the environment rig daemon startup on recorded, secrets included, in a private file; read at each start.",
      `EnvironmentFile=-${percent(opts.environmentFile)}`,
    ] : []),
    `# A port another process holds, or another failed bind, ends the daemon with ${DAEMON_LISTEN_FAILED_EXIT_CODE}: that needs a look, not a restart.`,
    "Restart=on-failure",
    `RestartPreventExitStatus=${DAEMON_LISTEN_FAILED_EXIT_CODE}`,
    "# SIGTERM to the daemon only; seats run in their own systemd user scope, so a stop or restart leaves them running.",
    "KillMode=mixed",
    `StandardOutput=append:${percent(install.logFile)}`,
    `StandardError=append:${percent(install.logFile)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The launchd agent for this install. launchd can't leave one exit status unrestarted, so the job names launchd as the
 *  daemon's supervisor: the daemon then ends a failed bind with 0, which KeepAlive's SuccessfulExit false doesn't restart,
 *  while a crash or any other failure is restarted. AbandonProcessGroup keeps the seats' tmux server, which shares the
 *  daemon's process group, running when the daemon stops. ProcessType Interactive: with no ProcessType launchd throttles
 *  the job's CPU and I/O, and the seats are its children. With `environmentFile` (rig daemon startup on), /bin/sh reads that
 *  private file and execs node (LAUNCHD_ENVIRONMENT_WRAPPER): the plist itself stays an ordinary, readable agent that
 *  holds no secret, and launchctl print shows none. */
export function renderLaunchdPlist(install: StartupInstall, label: string, userHome: string, opts: { environmentFile?: string } = {}): string {
  refuseControlCharacters(install, "launchd agent");
  const string = (value: string) => `<string>${xml(value)}</string>`;
  const env: Array<[string, string]> = [[DAEMON_SUPERVISOR_ENV, "launchd"], ...install.env];
  const program = opts.environmentFile
    ? ["/bin/sh", "-c", LAUNCHD_ENVIRONMENT_WRAPPER, opts.environmentFile, install.node, install.entry]
    : [install.node, install.entry];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>Label</key>",
    `\t${string(label)}`,
    "\t<key>ProgramArguments</key>",
    "\t<array>",
    ...program.map((arg) => `\t\t${string(arg)}`),
    "\t</array>",
    "\t<key>EnvironmentVariables</key>",
    "\t<dict>",
    ...env.flatMap(([key, value]) => [`\t\t<key>${xml(key)}</key>`, `\t\t${string(value)}`]),
    "\t</dict>",
    "\t<key>WorkingDirectory</key>",
    `\t${string(userHome)}`,
    "\t<key>RunAtLoad</key>",
    "\t<true/>",
    "\t<key>KeepAlive</key>",
    "\t<dict>",
    "\t\t<key>SuccessfulExit</key>",
    "\t\t<false/>",
    "\t\t<key>Crashed</key>",
    "\t\t<true/>",
    "\t</dict>",
    "\t<key>AbandonProcessGroup</key>",
    "\t<true/>",
    "\t<key>ProcessType</key>",
    "\t<string>Interactive</string>",
    "\t<key>StandardOutPath</key>",
    `\t${string(install.logFile)}`,
    "\t<key>StandardErrorPath</key>",
    `\t${string(install.logFile)}`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export interface StartupFileTarget {
  platform: NodeJS.Platform;
  userHome: string;
  uid: number | undefined;
  user: string | undefined;
  /** XDG_CONFIG_HOME, when this shell sets it. */
  xdgConfigHome: string | undefined;
  /** Whether OPENRIG_HOME exists yet: the manager opens the log there and doesn't make the folder. */
  homeExists: boolean;
}

// What changes how seats reach their providers: proxies, CA files, and the providers' own URLs and switches (Bedrock,
// Vertex). Listed first, since a seat that loses one fails quietly.
const PROVIDER_SETTING = /^(?:(?:HTTPS?|ALL|NO|FTP)_PROXY|(?:https?|all|no|ftp)_proxy|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|SSL_CERT_(?:FILE|DIR)|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|(?:ANTHROPIC|OPENAI|CLAUDE_CODE|CLAUDE|CODEX|GEMINI|GOOGLE|OPENROUTER|AWS|AZURE|VERTEX|CLOUD_ML|BEDROCK)_[A-Z0-9_]+)$/;
// A fixed set of the terminal's and the login's own variables, which the manager provides itself or a daemon doesn't need.
// Only these are kept out of the list, so a name nobody thought of still shows. TMUX stays listed: it can say which tmux
// server holds the seats.
const SESSION_NOISE = /^(?:HOME|USER|LOGNAME|SHELL|MAIL|PWD|OLDPWD|SHLVL|_|TERM|TERM_[A-Z_]+|COLORTERM|TMUX_PANE|SSH_[A-Z_]+|XDG_SESSION_[A-Z_]+|XDG_SEAT|XDG_VTNR|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY)$/;

/** The names a hand start would pass that the file leaves out, for --print's stderr: provider settings first, then the
 *  secret-looking names, then the rest; the terminal's and login's own are counted apart. */
export function notCarriedGroups(names: readonly string[]): { provider: string[]; secret: string[]; other: string[]; hidden: string[] } {
  const groups = { provider: [] as string[], secret: [] as string[], other: [] as string[], hidden: [] as string[] };
  for (const name of names) {
    if (SECRET_NAME.test(name)) groups.secret.push(name);
    else if (PROVIDER_SETTING.test(name)) groups.provider.push(name);
    else if (SESSION_NOISE.test(name)) groups.hidden.push(name);
    else groups.other.push(name);
  }
  return groups;
}

/** The folder `rig daemon startup on` writes this user's systemd unit to, as the earlier samples did: $XDG_CONFIG_HOME's
 *  systemd/user when this shell sets an absolute one, else ~/.config/systemd/user. */
export function systemdUserUnitDir(userHome: string, xdgConfigHome: string | undefined): string {
  const config = xdgConfigHome && path.isAbsolute(xdgConfigHome) ? xdgConfigHome : path.join(userHome, ".config");
  return path.join(config, "systemd", "user");
}

/** The file `rig daemon startup --print` prints for this platform, where it goes, and how to load it (for stderr). */
export function renderStartupFile(install: StartupInstall, target: StartupFileTarget): { manager: StartupManager; name: string; path: string; content: string; guidance: string[] } {
  const names = startupNames(install.home);
  // While a daemon started by hand holds the port, the manager's daemon ends at once: exit 69 under systemd, which
  // RestartPreventExitStatus keeps from restarting, and exit 0 under launchd (D1), which KeepAlive doesn't restart.
  const stopFirst = (what: string) => `First stop a daemon you started yourself (rig daemon stop): while it holds the port, ${what}. The seats keep running.`;
  // The manager opens the daemon's log in OPENRIG_HOME and doesn't make the folder, so it's made before the manager starts.
  const makeHome = target.homeExists ? [] : [`  mkdir -p ${shellWord(install.home)}`];
  const groups = notCarriedGroups(install.notCarried);
  const listed = groups.provider.length + groups.secret.length + groups.other.length > 0;
  const tail = [
    ...(listed ? [
      "A daemon you start by hand (rig daemon start) would also get these from this shell; the file leaves them out (names only, never values):",
      ...(groups.provider.length ? [`  Proxy, CA and provider settings: ${groups.provider.join(", ")}`] : []),
      ...(groups.secret.length ? [`  Secret by their names: ${groups.secret.join(", ")}`] : []),
      ...(groups.other.length ? [`  Others: ${groups.other.join(", ")}`] : []),
      `If the daemon or its agents need one, give it to the manager yourself (getting-started, "Run the daemon under a supervisor").`,
    ] : []),
    ...(groups.hidden.length ? [`Not listed: this terminal's and login's own (${groups.hidden.join(", ")}), which the manager gives the daemon itself or a daemon doesn't need.`] : []),
    "Then check it with: rig daemon status",
    "Or run rig daemon startup on, which does all of this and also records the rest of this shell's environment, secrets included, in a private file the daemon reads.",
  ];
  if (target.platform === "darwin") {
    const file = path.join(target.userHome, "Library", "LaunchAgents", `${names.label}.plist`);
    const domain = `gui/${target.uid ?? "$(id -u)"}`;
    return {
      manager: "launchd", name: names.label, path: file, content: renderLaunchdPlist(install, names.label, target.userHome),
      guidance: [
        `This is the launchd agent for this install (OPENRIG_HOME=${install.home}). Nothing was written or loaded.`,
        stopFirst("the agent's daemon ends with exit 0, which launchd doesn't restart"),
        `To use it, save it and load it${makeHome.length ? " (OPENRIG_HOME doesn't exist yet, and launchd writes the daemon's log there, so the first step makes it)" : ""}:`,
        ...makeHome,
        `  mkdir -p ${shellWord(path.dirname(file))}`,
        `  rig daemon startup --print > ${shellWord(file)}`,
        `  launchctl bootstrap ${domain} ${shellWord(file)}`,
        "It starts now and at each login to this Mac's desktop, not at boot.",
        ...tail,
      ],
    };
  }
  if (target.platform === "linux") {
    const dir = systemdUserUnitDir(target.userHome, target.xdgConfigHome);
    const file = path.join(dir, names.unit);
    return {
      manager: "systemd", name: names.unit, path: file, content: renderSystemdUnit(install, names.unit),
      guidance: [
        `This is the systemd user unit for this install (OPENRIG_HOME=${install.home}). Nothing was written or enabled.`,
        stopFirst("the unit's start ends with exit 69, which systemd doesn't restart"),
        `To use it, save it, then enable and start it${makeHome.length ? " (OPENRIG_HOME doesn't exist yet, and systemd writes the daemon's log there, so the first step makes it)" : ""}:`,
        ...makeHome,
        `  mkdir -p ${shellWord(dir)}`,
        `  rig daemon startup --print > ${shellWord(file)}`,
        "  systemctl --user daemon-reload",
        `  systemctl --user enable --now ${names.unit}`,
        `To start it at boot and keep it running after you log out: loginctl enable-linger ${target.user ? shellWord(target.user) : "$USER"}`,
        ...tail,
      ],
    };
  }
  throw new Error(`rig daemon startup --print prints a launchd agent (macOS) or a systemd user unit (Linux); this system is ${target.platform}.`);
}

// ── Reading the registration ──────────────────────────────────────────────────────────────────────────────────────────

export interface ProbeRun {
  /** The exit status, or null when the program didn't exit normally. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the program couldn't be run or was stopped (not installed, timed out): there is no answer to read. */
  failure?: string;
}

export interface StartupProbeDeps {
  platform: NodeJS.Platform;
  /** Runs a command (read-only for status; the manager's own start, stop and load for daemon-startup-control.ts); never
   *  throws. `timeoutMs`: longer than a probe's 5 s, for a manager's start or load. */
  exec: (file: string, args: string[], opts?: { timeoutMs?: number }) => Promise<ProbeRun>;
  /** Whether a file is there, or why that couldn't be read. */
  fileState: (file: string) => "present" | "missing" | { failure: string };
  /** The file's real path, or the path itself when it can't be resolved. */
  realpath: (file: string) => string;
  /** A file's text (the private environment file a registration names), null when it isn't there, or why it couldn't be
   *  read. Absent: such a file is unread. */
  readText?: (file: string) => string | null | { failure: string };
  userHome: string;
  uid: number | undefined;
  user: string | undefined;
  install: StartupInstall;
  /** XDG_CONFIG_HOME, when this shell sets it: where this user's systemd unit files are (systemdUserUnitDir). */
  xdgConfigHome?: string;
}

/** The environment a registration gives the daemon, against this shell's: `rig daemon startup on` records it, and a
 *  daemon started by the manager keeps it until `on` runs again. */
export interface StartupEnvironment {
  /** The private file the registration names, when it names one. */
  file?: string;
  /** current: what this shell would record now; differs: not (`names` says where); missing: the file isn't there, so the
   *  daemon starts without it; unread: it couldn't be read; none: the registration names no such file (a hand install). */
  state: "current" | "differs" | "missing" | "unread" | "none";
  names?: string[];
  recordedAt?: string;
  reason?: string;
}

export interface StartupRegistration {
  /** null: this platform's login registration isn't read (Windows and others). */
  manager: StartupManager | null;
  /** A registration (a file, or a job the manager has loaded) was found under `name`, or the probe couldn't tell. */
  registered: boolean;
  /** The label or unit read. */
  name?: string;
  /** The name is the fixed one the earlier samples used. */
  earlierName?: boolean;
  /** Under the earlier name, and whose home it runs couldn't be read: it may run another home's daemon, so it reads unknown,
   *  and nothing here turns it off or says to; `on` and `rig destroy` name it, with how to look. */
  homeUnknown?: true;
  /** Where the agent's plist or the unit's file is. */
  file?: string;
  startsAtLogin: StartupVerdict | "not-checked";
  /** Why no or unknown, in words. */
  reason?: string;
  /** A command that turns on a registration that is there but off. */
  turnOn?: string;
  /** Present once a registration was found. */
  matches?: { verdict: StartupVerdict; differences: string[]; reason?: string };
  /** Whether the manager runs it now, in words. */
  now?: string;
  /** The PID the manager runs now, when it runs one. */
  nowPid?: number;
  /** systemd only: whether the user manager runs at boot and after logout (loginctl's Linger). `untilRestart`: the unit is
   *  enabled only until this machine restarts, so it doesn't start at boot whatever linger says. */
  linger?: { verdict: StartupVerdict; reason?: string; untilRestart?: true };
  /** With no registration: something found under the earlier name that isn't this home's, or why systemctl's answer was
   *  read from the unit folder instead. */
  note?: string;
  /** The environment it gives the daemon, against this shell's (present once a file was read). */
  environment?: StartupEnvironment;
}

export const firstLine = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
export const ranWith = (run: ProbeRun, what: string): string =>
  run.failure ? `${what}: ${run.failure}` : `${what} exited ${run.code ?? "abnormally"}${firstLine(run.stderr) ? `: ${firstLine(run.stderr)}` : ""}`;

interface RegisteredRun {
  program?: string;
  entry?: string;
  env: Map<string, string>;
  /** Variables may also come from somewhere this doesn't read (a unit's EnvironmentFile=). */
  moreEnvUnread?: string;
}

/** Reads the private environment file a registration names: its variables merged over `env` (the file's win, as in
 *  systemd and in the agent's /bin/sh), and how it compares with what this shell would record now. */
function withEnvironmentFile(deps: Pick<StartupProbeDeps, "readText" | "install">, file: string, env: Map<string, string>): { env: Map<string, string>; environment: StartupEnvironment; unread?: string } {
  const text = deps.readText ? deps.readText(file) : { failure: "this CLI can't read it" };
  if (text === null) return { env, environment: { file, state: "missing" } };
  if (typeof text === "object") return { env, environment: { file, state: "unread", reason: text.failure }, unread: `its environment file couldn't be read (${text.failure})` };
  const read = readEnvironmentFile(text);
  if ("unread" in read) return { env, environment: { file, state: "unread", reason: read.unread }, unread: `its environment file couldn't be read (${read.unread})` };
  const merged = new Map([...env, ...read.env]);
  const recorded = new Map([...merged].filter(([name]) => name !== DAEMON_SUPERVISOR_ENV));
  const now = new Map([...deps.install.env, ...deps.install.privateEnv]);
  const names = [...new Set([...recorded.keys(), ...now.keys()])].filter((name) => recorded.get(name) !== now.get(name)).sort();
  return { env: merged, environment: { file, state: names.length ? "differs" : "current", ...(names.length ? { names } : {}), ...(read.recordedAt ? { recordedAt: read.recordedAt } : {}) } };
}

/** Whether a registration runs what `rig daemon start` would run for this home: the same node and daemon entry (by real
 *  path), for the same home, port and database. Any field this can't read makes the answer unknown, unless another differs. */
export function compareToInstall(run: RegisteredRun, deps: Pick<StartupProbeDeps, "realpath" | "userHome" | "install">): NonNullable<StartupRegistration["matches"]> {
  const { install } = deps;
  const differences: string[] = [];
  const unread: string[] = [];
  const samePath = (a: string, b: string) => a === b || deps.realpath(a) === deps.realpath(b);
  if (run.program === undefined) unread.push("its program");
  else if (!samePath(run.program, install.node)) differences.push(`node: it runs ${run.program}; this install runs ${install.node}`);
  if (run.entry === undefined) unread.push("its daemon entry");
  else if (!samePath(run.entry, install.entry)) differences.push(`daemon entry: it runs ${run.entry}; this install's is ${install.entry}`);
  // The daemon's own reading of each: the variable (or its earlier RIGGED_ name), else its default. A file this can't read
  // may set any of them, and systemd gives the file precedence over Environment=, so then a visible value is no answer
  // either way; a different node or entry above stays definite.
  const value = (primary: string, legacy: string, fallback: () => string): string | undefined => {
    if (run.moreEnvUnread) return undefined;
    return run.env.get(primary) || run.env.get(legacy) || fallback();
  };
  const home = value("OPENRIG_HOME", "RIGGED_HOME", () => path.join(deps.userHome, ".openrig"));
  if (home === undefined) unread.push("OPENRIG_HOME");
  else if (path.resolve(home) !== install.home) differences.push(`OPENRIG_HOME: it uses ${home}; this home is ${install.home}`);
  const port = value("OPENRIG_PORT", "RIGGED_PORT", () => "7433");
  if (port === undefined) unread.push("OPENRIG_PORT");
  else if (port !== install.port) differences.push(`port: it uses ${port}; this home's daemon.port is ${install.port}`);
  const db = value("OPENRIG_DB", "RIGGED_DB", () => path.join(home ?? install.home, "openrig.sqlite"));
  // The daemon opens a relative path from its working directory: under either manager that's the user's home (the agent's
  // WorkingDirectory, a user unit's default), not the directory this command runs in. This install's is already anchored
  // where `rig daemon startup on` runs.
  // The file each one opens, as the system resolves the path: a ".." after a symbolic link goes up from where the link
  // points, which path.resolve (collapsing it first) doesn't follow. A file not there yet is its folder's, plus its name.
  const opens = (file: string, base: string): string => {
    const named = file.trim();
    if (named === "" || named === ":memory:") return file;
    const joined = path.isAbsolute(named) ? named : `${base}${path.sep}${named}`;
    const real = deps.realpath(joined);
    if (real !== joined) return real;
    const folder = deps.realpath(path.dirname(joined));
    return folder !== path.dirname(joined) ? path.join(folder, path.basename(joined)) : path.resolve(joined);
  };
  if (db === undefined) unread.push("OPENRIG_DB");
  else {
    // The message names the file it opens, the one compared: a relative path opens from the user's home.
    const opened = opens(db, deps.userHome);
    if (opened !== opens(install.db, process.cwd())) {
      const from = path.isAbsolute(db.trim()) ? "" : ", from the user's home, where the manager starts it";
      differences.push(`database: it uses ${db}${opened !== db ? ` (it opens ${opened}${from})` : ""}; this home's db.path is ${install.db}`);
    }
  }
  // The bind host, as the daemon reads OPENRIG_BIND_HOST (blank is unset): a start through the manager checks the daemon's
  // listeners where this home's config says they are.
  const declared = (text: string | undefined) => text?.trim() || undefined;
  const expectedBind = declared(install.env.find(([key]) => key === "OPENRIG_BIND_HOST")?.[1]);
  const bind = declared(run.env.get("OPENRIG_BIND_HOST"));
  const bindWords = (host: string | undefined) => host ?? "loopback and the tailnet (the default)";
  if (bind === undefined && run.moreEnvUnread) unread.push("OPENRIG_BIND_HOST");
  else if (bind !== expectedBind) differences.push(`bind host: it binds ${bindWords(bind)}; this home's binds ${bindWords(expectedBind)}`);
  if (differences.length) return { verdict: "no", differences };
  if (unread.length) return { verdict: "unknown", differences, reason: `${unread.join(", ")} couldn't be read${run.moreEnvUnread ? ` (${run.moreEnvUnread})` : ""}` };
  return { verdict: "yes", differences };
}

// launchd ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

interface LaunchdPrint { loaded: "yes" | "no" | "unknown"; reason?: string; path?: string; state?: string; pid?: string }

/** `launchctl print gui/<uid>/<label>`: loaded, not loaded (exit 113, "Could not find service"), or unknown. Only the
 *  header and the path, state and pid lines are read; anything else in it may change between macOS releases. */
export function readLaunchctlPrint(run: ProbeRun, domainTarget: string): LaunchdPrint {
  if (run.failure) return { loaded: "unknown", reason: ranWith(run, "launchctl print") };
  const text = `${run.stdout}\n${run.stderr}`;
  if (run.code !== 0) {
    if (run.code === 113 || /Could not find service/i.test(text)) return { loaded: "no" };
    return { loaded: "unknown", reason: ranWith(run, "launchctl print") };
  }
  const lines = run.stdout.split(/\r?\n/);
  if (lines.find((line) => line.trim())?.trim() !== `${domainTarget} = {`) return { loaded: "unknown", reason: "launchctl print's answer couldn't be read" };
  const field = (name: string) => lines.map((line) => line.match(new RegExp(`^\\t${name} = (.*)$`))?.[1]).find((found) => found !== undefined)?.trim();
  return { loaded: "yes", path: field("path"), state: field("state"), pid: field("pid") };
}

/** `launchctl print-disabled gui/<uid>`: launchd's override for the label, set by `launchctl disable` ("disabled", or
 *  "true" on older releases) or `launchctl enable` ("enabled", "false"), or none: then the plist's own Disabled key decides
 *  (launchd.plist(5)). */
export function readLaunchctlDisabled(run: ProbeRun, label: string): { override: "disabled" | "enabled" | "none" | "unknown"; reason?: string } {
  if (run.failure || run.code !== 0) return { override: "unknown", reason: ranWith(run, "launchctl print-disabled") };
  if (!/disabled services = \{/.test(run.stdout)) return { override: "unknown", reason: "launchctl print-disabled's answer couldn't be read" };
  for (const line of run.stdout.split(/\r?\n/)) {
    const found = line.match(/^\s*"([^"]+)" => (\S+)\s*$/);
    if (found?.[1] !== label) continue;
    if (found[2] === "disabled" || found[2] === "true") return { override: "disabled" };
    if (found[2] === "enabled" || found[2] === "false") return { override: "enabled" };
    return { override: "unknown", reason: `launchctl print-disabled lists ${label} as ${found[2]}` };
  }
  return { override: "none" };
}

async function readLaunchdLabel(deps: StartupProbeDeps, label: string): Promise<StartupRegistration & { home?: string }> {
  const domain = `gui/${deps.uid ?? ""}`;
  const print = readLaunchctlPrint(await deps.exec("launchctl", ["print", `${domain}/${label}`]), `${domain}/${label}`);
  const now = print.loaded === "yes"
    ? (print.state === "running" ? `running${print.pid ? ` (pid ${print.pid})` : ""}` : `loaded, ${print.state ?? "state unread"}`)
    : print.loaded === "no" ? undefined : `unknown (${print.reason})`;
  const pid = print.loaded === "yes" && print.pid && /^\d+$/.test(print.pid) ? Number(print.pid) : undefined;
  const nowPid = pid ? { nowPid: pid } : {};
  // launchd loads an agent at login from a LaunchAgents folder; a job loaded from anywhere else doesn't come back.
  const atLogin = (file: string) => file.endsWith(`/Library/LaunchAgents/${label}.plist`);
  // The file a loaded job came from first, then the per-user and the machine's LaunchAgents folders.
  const candidates = [...new Set([...(print.path && atLogin(print.path) ? [print.path] : []),
    path.join(deps.userHome, "Library", "LaunchAgents", `${label}.plist`), `/Library/LaunchAgents/${label}.plist`])];
  let file: string | undefined;
  for (const candidate of candidates) {
    const state = deps.fileState(candidate);
    if (typeof state === "object") return { manager: "launchd", name: label, registered: true, file: candidate, startsAtLogin: "unknown", reason: `${candidate} couldn't be read: ${state.failure}`, now, ...nowPid };
    if (state === "present") { file = candidate; break; }
  }
  if (!file) {
    if (print.loaded === "yes") {
      return { manager: "launchd", name: label, registered: true, file: print.path, startsAtLogin: "no", now, ...nowPid,
        reason: `it is loaded now${print.path ? ` from ${print.path}` : ""}, but no LaunchAgents folder holds its file, so launchd won't load it at the next login` };
    }
    // No file in either LaunchAgents folder, so launchd doesn't load it at the next login, whatever print couldn't answer.
    return { manager: "launchd", name: label, registered: false, startsAtLogin: "no",
      ...(print.loaded === "unknown" ? { note: `${print.reason}, and no LaunchAgents folder holds ${label}.plist` } : {}) };
  }
  const loadNow = `launchctl bootstrap ${domain} ${shellWord(file)}`;
  // Not loaded: that it loads at the next login is said only once it's known to (the yes below); disabled, it doesn't.
  const nowWords = now ?? "not loaded now";
  const loadsAtLogin = now === undefined ? { now: `not loaded now; it loads at the next login, or now with: ${loadNow}` } : {};
  const converted = await deps.exec("plutil", ["-convert", "json", "-o", "-", file]);
  let plist: Record<string, unknown> | undefined;
  if (!converted.failure && converted.code === 0) {
    try { const parsed = JSON.parse(converted.stdout) as unknown; if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) plist = parsed as Record<string, unknown>; } catch { /* unread below */ }
  }
  if (!plist) {
    return { manager: "launchd", name: label, registered: true, file, startsAtLogin: "unknown", now: nowWords, ...nowPid,
      reason: `its file couldn't be read (${converted.failure || converted.code !== 0 ? ranWith(converted, "plutil") : "plutil's answer wasn't a plist"})`,
      matches: { verdict: "unknown", differences: [], reason: "its file couldn't be read" } };
  }
  const args = Array.isArray(plist["ProgramArguments"]) ? (plist["ProgramArguments"] as unknown[]) : [];
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const envRecord = plist["EnvironmentVariables"] && typeof plist["EnvironmentVariables"] === "object" ? plist["EnvironmentVariables"] as Record<string, unknown> : {};
  let env = new Map(Object.entries(envRecord).flatMap(([key, value]) => (typeof value === "string" ? [[key, value] as [string, string]] : [])));
  // An agent rig daemon startup on wrote: /bin/sh reads the private environment file, then execs node with the entry.
  const wrapped = args[0] === "/bin/sh" && args[1] === "-c" && args[2] === LAUNCHD_ENVIRONMENT_WRAPPER && typeof args[3] === "string";
  let environment: StartupEnvironment = { state: "none" };
  let moreEnvUnread: string | undefined;
  if (wrapped) {
    const read = withEnvironmentFile(deps, args[3] as string, env);
    ({ env, environment } = read);
    moreEnvUnread = read.unread;
  }
  const matches = compareToInstall({ program: wrapped ? text(args[4]) : text(plist["Program"]) ?? text(args[0]), entry: text(args[wrapped ? 5 : 1]), env,
    ...(moreEnvUnread ? { moreEnvUnread } : {}) }, deps);
  // A file /bin/sh reads that couldn't be read may set OPENRIG_HOME too, so the home is then unknown (as for a unit).
  const home = moreEnvUnread ? undefined : env.get("OPENRIG_HOME") || env.get("RIGGED_HOME") || path.join(deps.userHome, ".openrig");
  const base = { manager: "launchd" as const, name: label, registered: true, file, matches, now: nowWords, ...nowPid, home, environment };
  // KeepAlive implies RunAtLoad; with neither, launchd loads the job at login without starting it.
  const keepAlive = plist["KeepAlive"];
  if (plist["RunAtLoad"] !== true && !(keepAlive === true || (keepAlive && typeof keepAlive === "object"))) {
    return { ...base, startsAtLogin: "no", reason: "its file sets neither RunAtLoad nor KeepAlive, so launchd loads it at login without starting it" };
  }
  // The file's Disabled key is the default; launchctl enable or disable overrides it.
  const disabledByFile = plist["Disabled"];
  if (disabledByFile !== undefined && typeof disabledByFile !== "boolean") {
    return { ...base, startsAtLogin: "unknown", reason: "its file's Disabled key isn't true or false" };
  }
  const disabled = readLaunchctlDisabled(await deps.exec("launchctl", ["print-disabled", domain]), label);
  const turnOn = `launchctl enable ${domain}/${label}`;
  if (disabled.override === "unknown") return { ...base, startsAtLogin: "unknown", reason: `whether launchd has it disabled couldn't be read (${disabled.reason})` };
  if (disabled.override === "disabled") return { ...base, startsAtLogin: "no", reason: "launchd has it disabled", turnOn };
  if (disabled.override === "none" && disabledByFile === true) {
    return { ...base, startsAtLogin: "no", reason: "its file sets Disabled, and launchd has no override for it", turnOn };
  }
  return { ...base, startsAtLogin: "yes", ...loadsAtLogin };
}

// systemd ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

const ENABLE_STATES = new Set(["enabled", "enabled-runtime", "linked", "linked-runtime", "alias", "masked", "masked-runtime", "static", "indirect", "disabled", "generated", "transient", "bad"]);

/** `systemctl --user is-enabled <unit>`: the word it prints, read rather than its exit status (0 also means static or
 *  generated); not-found (exit 4) means there is no unit file. systemd 252 and earlier print no word for a missing unit:
 *  they exit 1 and say "Failed to get unit file state for <unit>: No such file or directory" on stderr, the answer 253
 *  prints as not-found, so that reads as not-found too. A failure to reach the user manager, or any other error, is
 *  unknown. */
export function readIsEnabled(run: ProbeRun): { state?: string; reason?: string } {
  if (run.failure) return { reason: ranWith(run, "systemctl --user is-enabled") };
  const word = firstLine(run.stdout);
  if (word === "not-found" || ENABLE_STATES.has(word)) return { state: word };
  if (!word && run.code === 1 && /^Failed to get unit file state for .+: No such file or directory$/m.test(run.stderr)) return { state: "not-found" };
  return { reason: ranWith(run, "systemctl --user is-enabled") };
}

/** Splits a systemd value into its items by systemd.syntax's quoting: double or single quotes around an item, C escapes. */
export function splitSystemdItems(text: string): string[] {
  const items: string[] = [];
  let i = 0;
  const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"', "'": "'", s: " ", a: "\u0007", b: "\b", f: "\f", v: "\v" };
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (i >= text.length) break;
    let item = "";
    while (i < text.length && !/\s/.test(text[i]!)) {
      const quote = text[i];
      if (quote === '"' || quote === "'") {
        i++;
        while (i < text.length && text[i] !== quote) {
          if (text[i] === "\\" && i + 1 < text.length) { item += escapes[text[i + 1]!] ?? text[i + 1]!; i += 2; }
          else item += text[i++];
        }
        i++;
      } else if (text[i] === "\\" && i + 1 < text.length) { item += escapes[text[i + 1]!] ?? text[i + 1]!; i += 2; }
      else item += text[i++];
    }
    items.push(item);
  }
  return items;
}

/** `systemctl --user show <unit> -p …` lines: Key=Value, one per property. */
export function readSystemctlShow(stdout: string): Map<string, string> {
  const properties = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0 && !properties.has(line.slice(0, at))) properties.set(line.slice(0, at), line.slice(at + 1));
  }
  return properties;
}

/** The program and daemon entry from show's ExecStart, `{ path=… ; argv[]=… ; … }`. argv[] is joined with spaces and not
 *  quoted, so the entry is what follows the program, up to the end or an expected entry's own length. */
export function readExecStart(value: string, expectedEntry: string): { program?: string; entry?: string } {
  const program = value.match(/(?:^|\{ )path=(.*?) ; /)?.[1];
  const argv = value.match(/ argv\[\]=(.*?) ; ignore_errors=/)?.[1];
  if (!program || argv === undefined) return {};
  const first = argv.startsWith(`${program} `) ? `${program} ` : `${argv.split(" ")[0]} `;
  const rest = argv.startsWith(first) ? argv.slice(first.length) : "";
  if (!rest) return { program };
  if (rest === expectedEntry || rest.startsWith(`${expectedEntry} `)) return { program, entry: expectedEntry };
  return { program, entry: rest.split(" ")[0] };
}

async function readSystemdUnit(deps: StartupProbeDeps, unit: string): Promise<StartupRegistration & { home?: string; homeUnread?: string }> {
  const enabled = readIsEnabled(await deps.exec("systemctl", ["--user", "is-enabled", unit]));
  if (!enabled.state) {
    // No answer from systemctl (not installed, no user manager from this shell, a timeout, an error): a unit that
    // `rig daemon startup on` wrote, or the earlier samples did, is a file in this user's unit folder. With none there, this
    // home has no such unit; one there, or a folder that can't be read, stays unknown.
    const file = path.join(systemdUserUnitDir(deps.userHome, deps.xdgConfigHome), unit);
    const state = deps.fileState(file);
    if (state === "missing") return { manager: "systemd", name: unit, registered: false, startsAtLogin: "no", note: `${enabled.reason}, and ${file} isn't there` };
    return { manager: "systemd", name: unit, registered: true, startsAtLogin: "unknown",
      ...(state === "present" ? { file, reason: enabled.reason } : { reason: `${enabled.reason}, and ${file} couldn't be read (${state.failure})` }) };
  }
  if (enabled.state === "not-found") return { manager: "systemd", name: unit, registered: false, startsAtLogin: "no" };
  const shown = await deps.exec("systemctl", ["--user", "show", unit, "-p", "LoadState", "-p", "ActiveState", "-p", "SubState", "-p", "MainPID",
    "-p", "FragmentPath", "-p", "NeedDaemonReload", "-p", "ExecStart", "-p", "Environment", "-p", "EnvironmentFiles"]);
  let matches: NonNullable<StartupRegistration["matches"]>;
  let now: string;
  let file: string | undefined;
  let home: string | undefined;
  // Why the home it runs couldn't be read, when it couldn't: the earlier samples' name is this home's only by its home.
  let homeUnread: string | undefined;
  let nowPid: number | undefined;
  let environment: StartupEnvironment | undefined;
  if (shown.failure || shown.code !== 0) {
    matches = { verdict: "unknown", differences: [], reason: ranWith(shown, "systemctl --user show") };
    now = `unknown (${ranWith(shown, "systemctl --user show")})`;
    homeUnread = ranWith(shown, "systemctl --user show");
  } else {
    const p = readSystemctlShow(shown.stdout);
    file = p.get("FragmentPath") || undefined;
    const reload = p.get("NeedDaemonReload") === "yes" ? " Its file changed since systemd read it: run systemctl --user daemon-reload." : "";
    const active = p.get("ActiveState");
    now = active === "active" ? `running${p.get("MainPID") && p.get("MainPID") !== "0" ? ` (pid ${p.get("MainPID")})` : ""}`
      : active === "failed" ? `failed; see: systemctl --user status ${unit}`
        : active ? `not running (${active}${p.get("SubState") ? `, ${p.get("SubState")}` : ""})` : "unknown (systemctl --user show named no state)";
    const mainPid = Number(p.get("MainPID"));
    if (active === "active" && Number.isSafeInteger(mainPid) && mainPid > 0) nowPid = mainPid;
    if (p.get("LoadState") !== "loaded") {
      matches = { verdict: "unknown", differences: [], reason: `systemd reads it as ${p.get("LoadState") ?? "unknown"}.${reload || " Run: systemctl --user daemon-reload"}` };
      homeUnread = `systemd reads it as ${p.get("LoadState") ?? "unknown"}`;
    } else {
      const env = new Map(splitSystemdItems(p.get("Environment") ?? "").flatMap((item) => {
        const at = item.indexOf("=");
        return at > 0 ? [[item.slice(0, at), item.slice(at + 1)] as [string, string]] : [];
      }));
      let envFiles = p.get("EnvironmentFiles")?.trim();
      let unitEnv = env;
      let moreEnvUnread = envFiles ? "its EnvironmentFile= may set them" : undefined;
      // The private file rig daemon startup on names, alone: read it (systemd reads it the same way at each start).
      const listed = [...(envFiles ?? "").matchAll(/(\S.*?) \(ignore_errors=(?:yes|no)\)/g)].map((found) => found[1]!.trim());
      if (listed.length === 1 && listed[0] === startupEnvironmentFile(deps.install.home)) {
        const read = withEnvironmentFile(deps, listed[0], env);
        ({ env: unitEnv, environment } = read);
        moreEnvUnread = read.unread;
        envFiles = read.unread ? envFiles : undefined;
      } else if (!envFiles) environment = { state: "none" };
      const exec = readExecStart(p.get("ExecStart") ?? "", deps.install.entry);
      matches = compareToInstall({ ...exec, env: unitEnv, ...(moreEnvUnread ? { moreEnvUnread } : {}) }, deps);
      if (reload && matches.verdict !== "no") matches = { ...matches, verdict: "unknown", reason: reload.trim() };
      if (envFiles) homeUnread = "its EnvironmentFile= may set OPENRIG_HOME";
      else home = unitEnv.get("OPENRIG_HOME") || unitEnv.get("RIGGED_HOME") || path.join(deps.userHome, ".openrig");
    }
  }
  const base = { manager: "systemd" as const, name: unit, registered: true, file, matches, now, home, homeUnread, ...(nowPid ? { nowPid } : {}), ...(environment ? { environment } : {}) };
  if (enabled.state === "enabled" || enabled.state === "enabled-runtime") {
    const linger = await deps.exec("loginctl", ["show-user", String(deps.uid ?? ""), "-p", "Linger"]);
    const found = !linger.failure && linger.code === 0 ? linger.stdout.match(/^Linger=(yes|no)\s*$/m)?.[1] : undefined;
    return {
      ...base, startsAtLogin: "yes",
      ...(enabled.state === "enabled-runtime" ? { reason: "it is enabled-runtime, so only until this machine restarts" } : {}),
      linger: {
        ...(found ? { verdict: found === "yes" ? "yes" as const : "no" as const } : { verdict: "unknown" as const, reason: linger.failure || linger.code !== 0 ? ranWith(linger, "loginctl show-user") : "loginctl's answer couldn't be read" }),
        // Linger starts the user manager at boot; it doesn't keep an enablement that lasts only until the restart.
        ...(enabled.state === "enabled-runtime" ? { untilRestart: true as const } : {}),
      },
    };
  }
  return {
    ...base, startsAtLogin: "no", reason: `it is ${enabled.state}`,
    ...(enabled.state === "disabled" ? { turnOn: `systemctl --user enable --now ${unit}` } : {}),
    ...(enabled.state === "masked" ? { turnOn: `systemctl --user unmask ${unit}, then systemctl --user enable --now ${unit}` } : {}),
  };
}

/** Reads this home's login registration: the per-home name first, then the earlier fixed name. */
export async function readStartupRegistration(deps: StartupProbeDeps): Promise<StartupRegistration> {
  const manager: StartupManager | null = deps.platform === "darwin" ? "launchd" : deps.platform === "linux" ? "systemd" : null;
  if (!manager) return { manager: null, registered: false, startsAtLogin: "not-checked" };
  const names = startupNames(deps.install.home);
  const own = manager === "launchd" ? names.label : names.unit;
  const earlier = manager === "launchd" ? EARLIER_STARTUP_NAMES.label : EARLIER_STARTUP_NAMES.unit;
  const read = (name: string) => (manager === "launchd" ? readLaunchdLabel(deps, name) : readSystemdUnit(deps, name));
  const strip = ({ home: _home, homeUnread: _unread, ...registration }: StartupRegistration & { home?: string; homeUnread?: string }): StartupRegistration => registration;
  const first = await read(own);
  if (first.registered) return strip(first);
  const second = await read(earlier);
  if (!second.registered) return { manager, name: own, registered: false, startsAtLogin: "no", ...(first.note ? { note: first.note } : {}) };
  if (second.home !== undefined && path.resolve(second.home) !== deps.install.home) {
    return { manager, name: own, registered: false, startsAtLogin: "no",
      note: `${manager === "launchd" ? "launchd agent" : "systemd user unit"} ${earlier}, the name the earlier samples used, is there for OPENRIG_HOME=${second.home}` };
  }
  // A registration under the earlier name is this home's only when it runs this home's daemon; when its home couldn't be
  // read (or nothing about it could), that's unknown, not this home's and not another's.
  if (second.home === undefined) return earlierHomeUnknown(second);
  return { ...strip(second), earlierName: true };
}

/** A registration under the earlier samples' fixed name whose home couldn't be read: unknown, flagged so nothing turns it off
 *  or says to, since it may run another home's daemon. */
function earlierHomeUnknown(read: StartupRegistration & { home?: string; homeUnread?: string }): StartupRegistration {
  const { home: _home, homeUnread, ...registration } = read;
  return { ...registration, earlierName: true, homeUnknown: true, startsAtLogin: "unknown",
    reason: `whether it runs this home's daemon couldn't be read (${homeUnread ?? registration.reason ?? "its OPENRIG_HOME wasn't read"})` };
}

/** The registration under the earlier samples' fixed name when whose home it runs couldn't be read, else undefined: `rig
 *  daemon startup on` and `rig destroy` name it, with how to look, and leave it as it is. */
export async function readEarlierHomeUnknown(deps: StartupProbeDeps): Promise<StartupRegistration | undefined> {
  const manager: StartupManager | null = deps.platform === "darwin" ? "launchd" : deps.platform === "linux" ? "systemd" : null;
  if (!manager) return undefined;
  const read: StartupRegistration & { home?: string; homeUnread?: string } = manager === "launchd"
    ? await readLaunchdLabel(deps, EARLIER_STARTUP_NAMES.label) : await readSystemdUnit(deps, EARLIER_STARTUP_NAMES.unit);
  return read.registered && read.home === undefined ? earlierHomeUnknown(read) : undefined;
}

/** The registration under the fixed name the earlier samples used, when it is this home's (or can't be told apart from it):
 *  `rig daemon startup on` turns it off so two registrations don't both start this home's daemon at login. */
export async function readEarlierRegistration(deps: StartupProbeDeps): Promise<StartupRegistration | undefined> {
  const manager: StartupManager | null = deps.platform === "darwin" ? "launchd" : deps.platform === "linux" ? "systemd" : null;
  if (!manager) return undefined;
  const earlier = manager === "launchd" ? EARLIER_STARTUP_NAMES.label : EARLIER_STARTUP_NAMES.unit;
  const read: StartupRegistration & { home?: string; homeUnread?: string } = manager === "launchd" ? await readLaunchdLabel(deps, earlier) : await readSystemdUnit(deps, earlier);
  const { home, homeUnread: _unread, ...registration } = read;
  if (!registration.registered || registration.startsAtLogin === "unknown") return undefined;
  // Only one shown to be this home's: one whose home couldn't be read is left as it is.
  if (home === undefined || path.resolve(home) !== deps.install.home) return undefined;
  return { ...registration, earlierName: true };
}

// ── What status prints ───────────────────────────────────────────────────────────────────────────────────────────────

/** What `rig daemon status` prints about starting at login. `daemonPid`: the daemon status read (daemon.json's PID, when it
 *  answers), so a daemon running beside the registration, started by hand, is named as such. */
export function startupStatusLines(registration: StartupRegistration, user?: string, daemon: { pid?: number } = {}): string[] {
  if (registration.startsAtLogin === "not-checked" || !registration.manager) {
    return ["Starts at login: not checked on this system (rig reads launchd agents on macOS and systemd user units on Linux)."];
  }
  const kind = registration.manager === "launchd" ? "launchd agent" : "systemd user unit";
  const named = `${kind} ${registration.name}${registration.earlierName ? ", the name the earlier samples used" : ""}`;
  const lines: string[] = [];
  const matches = registration.matches;
  const matchWords = !matches ? "" : matches.verdict === "yes" ? "; matches this install: yes"
    : matches.verdict === "no" ? "; matches this install: no" : `; matches this install: unknown (${matches.reason})`;
  if (registration.startsAtLogin === "unknown") {
    lines.push(`Starts at login: unknown (${named}: ${registration.reason})${matchWords}. This isn't evidence that it isn't set up.`);
  } else if (!registration.registered) {
    lines.push(`Starts at login: no (no ${kind} for this home${registration.note ? `; ${registration.note}` : ""}). Turn it on with: rig daemon startup on`);
  } else {
    const why = registration.startsAtLogin === "no" || registration.reason ? `: ${registration.reason}` : "";
    lines.push(`Starts at login: ${registration.startsAtLogin} (${named}${why})${matchWords}`);
  }
  if (registration.file) lines.push(`  File: ${registration.file}`);
  for (const difference of matches?.differences ?? []) lines.push(`  Differs: ${difference}`);
  if (matches?.verdict === "no") lines.push("  Update it to this install with: rig daemon startup on");
  if (registration.turnOn) lines.push(`  Turn it on with: ${registration.turnOn}`);
  if (registration.now) lines.push(`  Now: ${registration.now}`);
  // A daemon that answers for this home but isn't the one the manager runs: started by hand beside the registration.
  if (registration.registered && daemon.pid !== undefined && registration.nowPid !== daemon.pid && registration.now && !registration.now.startsWith("unknown")) {
    lines.push(`  The daemon running now (pid ${daemon.pid}) wasn't started by the ${kind}, so it won't come back after a crash. rig daemon restart hands it to the ${kind}.`);
  }
  const env = registration.environment;
  if (env && env.state !== "none") {
    const when = env.recordedAt ? ` at ${env.recordedAt}` : "";
    const shown = (env.names ?? []).slice(0, 8);
    const more = (env.names?.length ?? 0) > shown.length ? ` and ${env.names!.length - shown.length} more` : "";
    lines.push(env.state === "current" ? `  Environment: as rig daemon startup on recorded it${when}, the same as this shell's`
      : env.state === "differs" ? `  Environment: as rig daemon startup on recorded it${when}; this shell's differs in ${env.names!.length} (${shown.join(", ")}${more}). The daemon keeps the recorded one; to give it this shell's, run rig daemon startup on`
        : env.state === "missing" ? `  Environment: ${env.file} is missing, so the daemon starts without the environment rig daemon startup on recorded. Record it again with: rig daemon startup on`
          : `  Environment: ${env.file} couldn't be read (${env.reason}). This isn't evidence that it's wrong.`);
  }
  if (registration.linger?.untilRestart) {
    const keep = `Keep it enabled with: systemctl --user enable ${registration.name}`;
    lines.push(registration.linger.verdict === "no"
      ? `  At boot, with no login: no (it's enabled only until this machine restarts, and linger is off). ${keep}; then turn linger on with: loginctl enable-linger ${user ?? "$USER"}`
      : `  At boot, with no login: no (it's enabled only until this machine restarts). ${keep}`);
  } else if (registration.linger) {
    const { verdict, reason } = registration.linger;
    lines.push(verdict === "yes" ? "  At boot, with no login: yes (linger is on)"
      : verdict === "no" ? `  At boot, with no login: no (linger is off: it starts when you log in and stops when you log out). Turn it on with: loginctl enable-linger ${user ?? "$USER"}`
        : `  At boot, with no login: unknown (${reason})`);
  }
  return lines;
}

// ── Production probes ────────────────────────────────────────────────────────────────────────────────────────────────

/** How long one probe command may run when its caller names no other limit. */
export const PROBE_TIMEOUT_MS = 5_000;

export function realStartupProbeDeps(install: StartupInstall): StartupProbeDeps {
  let user: string | undefined;
  try { user = os.userInfo().username; } catch { user = process.env.USER; }
  return {
    platform: process.platform,
    exec: (file, args, opts) => new Promise((resolve) => {
      const timeout = opts?.timeoutMs ?? PROBE_TIMEOUT_MS;
      execFile(file, args, { encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) { resolve({ code: 0, stdout, stderr }); return; }
        const err = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string | null };
        if (typeof err.code === "number") { resolve({ code: err.code, stdout, stderr }); return; }
        const failure = err.code === "ENOENT" ? `${file} isn't installed` : err.killed ? `${file} timed out after ${timeout / 1000} s`
          : err.signal ? `${file} ended on ${err.signal}` : `${file} couldn't be run (${err.code ?? err.message})`;
        resolve({ code: null, stdout, stderr, failure });
      });
    }),
    fileState: (file) => {
      try { return fs.statSync(file).isFile() ? "present" : "missing"; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR" ? "missing" : { failure: code ?? String(error) };
      }
    },
    // The system's realpath(3): fs.realpathSync resolves "." and ".." in the text before it follows any link.
    realpath: (file) => { try { return fs.realpathSync.native(file); } catch { return file; } },
    readText: (file) => {
      try { return fs.readFileSync(file, "utf8"); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR" ? null : { failure: code ?? String(error) };
      }
    },
    userHome: os.homedir(),
    uid: process.getuid?.(),
    user,
    install,
    xdgConfigHome: process.env["XDG_CONFIG_HOME"],
  };
}
