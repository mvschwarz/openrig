import { accessSync, constants, lstatSync, readFileSync, statSync, type Stats } from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";
import { formatDaemonHostForUrl, recordedDaemonUrl } from "./client.js";
import { ConfigStore } from "./config-store.js";
import { REQUIRE_HOME_DAEMON_ENV } from "./cross-host-executor.js";
import { getOpenRigHome } from "./openrig-compat.js";
import { setSelectedEndpoint } from "./selected-endpoint.js";

/** What the selected-home check found: a warning to print first, and why the home names no daemon of its own. */
export interface SelectedHomeCheck {
  warning?: string;
  problem?: string;
}

/** #5755: an ssh entry that selects a home (remote_home) and no daemon address sets REQUIRE_HOME_DAEMON_ENV on its remote
 *  `rig` command (cross-host-executor.ts). That command must then use the daemon the selected home names, never the
 *  default address the CLI falls back to without one, which on such a machine is another installation's.
 *
 *  The home is OPENRIG_HOME as the ssh entry set it. Its daemon is the one daemon.json records, else a daemon.port (1 to
 *  65535) in its own config.json. A daemon.json that is there but can't be used (unreadable, not a regular file, a link
 *  that can't be followed, not JSON, or no usable endpoint) is a warning; the config's port is then used, if it is valid
 *  (PR 5934, maintainer comment 8261572126). Reads only that home's files; nothing is contacted. When the home names its
 *  daemon, that endpoint becomes the only one the rest of the command may use (selected-endpoint.ts). `problem` says why
 *  it names none. The check runs before dispatch for every marked invocation, rig auth included, so it can warn there
 *  too; whether the command then needs a daemon is decided at dispatch (stopUnlessNoDaemonNeeded). Only the first
 *  argument is examined to skip it: no arguments, --version, -V, --help, -h or help. */
export function checkSelectedHome(args: readonly string[], env: NodeJS.ProcessEnv = process.env): SelectedHomeCheck {
  setSelectedEndpoint(undefined);
  if (env[REQUIRE_HOME_DAEMON_ENV] !== "1") return {};
  if (args.length === 0 || ["--version", "-V", "--help", "-h", "help"].includes(args[0]!)) return {};
  const home = getOpenRigHome(env);
  const problem = (reason: string) =>
    `the selected OpenRig home ${home} ${reason}, so this command stopped before reaching any daemon (no other installation's is used). `
    + "Start that home's daemon, or set the entry's home with rig host edit <id> --remote-home <path>.";
  try {
    if (!statSync(home).isDirectory()) return { problem: problem("is not a directory") };
  } catch (err) {
    return { problem: problem((err as NodeJS.ErrnoException).code === "ENOENT" ? "does not exist" : "can't be read") };
  }
  try {
    accessSync(home, constants.R_OK | constants.X_OK);
  } catch {
    return { problem: problem("can't be read") };
  }
  // Each file is read once, and the endpoint comes from the very bytes that were checked: a file that changes or goes away
  // afterwards can't make the command use another endpoint, or the default.
  const record = path.join(home, "daemon.json");
  const read = readRecord(record);
  if (read.url !== undefined) {
    setSelectedEndpoint(read.url);
    return {};
  }
  const unusable = read.unusable;
  let configured: string | undefined;
  try {
    const { filePort, host, port } = new ConfigStore().resolveDaemonFromOneRead();
    // Port 0 passes the config's own check (a bind setting) but no client can reach it.
    if (filePort !== undefined && Number.isInteger(port) && port >= 1 && port <= 65535) {
      configured = `http://${formatDaemonHostForUrl(host)}:${port}`;
    }
  } catch {
    return { ...(unusable ? { warning: unusableWarning(home, record, unusable) } : {}), problem: problem("has a config.json that can't be read") };
  }
  if (unusable === undefined) {
    if (configured !== undefined) {
      setSelectedEndpoint(configured);
      return {};
    }
    return { problem: problem("records no daemon (no daemon.json, and its config.json names no usable daemon.port)") };
  }
  if (configured !== undefined) {
    // The record is never read again (daemon-lifecycle.ts readState), so it can't crash a later step or name its port.
    setSelectedEndpoint(configured, { recordUnusable: true });
    return { warning: `${unusableWarning(home, record, unusable)}; using the daemon.port in its config.json (${configured}) instead` };
  }
  return {
    warning: unusableWarning(home, record, unusable),
    problem: problem(`records no daemon (its daemon.json ${unusable}, and its config.json names no usable daemon.port)`),
  };
}

const unusableWarning = (home: string, record: string, reason: string) =>
  `the selected OpenRig home ${home} has a daemon.json (${record}) that ${reason}`;

/** The endpoint a home's daemon.json records, or why that record is there but unusable; neither when there is none. The
 *  entry is looked up without following it, so only an absent entry counts as no record, and anything but a regular file
 *  (a directory, a FIFO) is never opened, so it can't hold the command. A link is followed to a regular file. */
function readRecord(record: string): { url?: string; unusable?: string } {
  let entry: Stats;
  try {
    entry = lstatSync(record);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? {} : { unusable: "can't be read" };
  }
  if (entry.isSymbolicLink()) {
    try {
      entry = statSync(record);
    } catch {
      return { unusable: "is a link that can't be followed" };
    }
  }
  if (!entry.isFile()) return { unusable: "is not a regular file" };
  let text: string;
  try {
    text = readFileSync(record, "utf-8");
  } catch {
    return { unusable: "can't be read" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { unusable: "can't be parsed" };
  }
  const url = recordedDaemonUrl(parsed);
  return url === undefined ? { unusable: "names no usable daemon endpoint" } : { url };
}

/** Commands that need no OpenRig daemon (rig auth works on a Codex home, and auth login can start the Codex CLI), with
 *  every subcommand they hold. Only these run for a selected home that names no daemon; any other command that reaches
 *  its action stops there first. */
const NO_DAEMON = new WeakSet<Command>();

export function markNeedsNoDaemon(command: Command): Command {
  NO_DAEMON.add(command);
  return command;
}

function needsNoDaemon(command: Command | null): boolean {
  for (let c = command; c; c = c.parent) if (NO_DAEMON.has(c)) return true;
  return false;
}

/** A selected home's command that talks to a daemon, stopped before its action because the home names none. */
export class SelectedHomeStop extends Error {}

let stopProblem: string | undefined;
const hooked = new WeakSet<Command>();

/** Holds `problem` (checkSelectedHome's) for this run of `program`: the action command it resolves stops with it before
 *  its action runs, unless that command needs no daemon. Commander has resolved the command by then, so however its
 *  argv is spelled, the decision is the command's own. */
export function stopUnlessNoDaemonNeeded(program: Command, problem: string | undefined): void {
  stopProblem = problem;
  if (hooked.has(program)) return;
  hooked.add(program);
  program.hook("preAction", (_program, action) => {
    if (stopProblem !== undefined && !needsNoDaemon(action)) throw new SelectedHomeStop(stopProblem);
  });
}
