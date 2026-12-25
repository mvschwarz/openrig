import { BUILD_INFO, type BuildInfo } from "./build-info.js";

export const DAEMON_ENTRY_HELP = `Usage: node <daemon>/dist/index.js

The OpenRig daemon entry. Running it starts a daemon: it opens and migrates the database of
its OpenRig home and starts the daemon's services. rig daemon start runs it, and so does a
supervisor (systemd, launchd) with the daemon in the foreground.

It takes no arguments. Its environment sets it up: OPENRIG_HOME, OPENRIG_PORT, OPENRIG_DB,
OPENRIG_BIND_HOST and the others rig daemon start passes. Any other argument is ignored, with a
warning, and the daemon starts from its environment. For the options, run
rig daemon start --help.

  -h, --help     print this and exit, starting nothing
  -V, --version  print the build's version and exit, starting nothing
`;

/** What the entry does with its arguments: answer and exit 0 (help, version), or warn and start the daemon anyway. */
export type DaemonEntryAnswer =
  | { exit: true; stdout: string }
  | { exit: false; stderr: string };

function entryVersion(info: BuildInfo): string {
  if (!info.commit) return "unstamped development build";
  const short = info.commit.slice(0, 8);
  const semver = info.semver ?? "unknown version";
  return info.dirty ? `${semver} (${short}, dirty)` : `${semver} (${short})`;
}

/** The entry reads no arguments, so before this a help or version request, or a --db or --port meant for
 *  rig daemon start, was ignored without a word and a daemon started on the home's own database. Asked for help or a
 *  version, wherever it appears, the entry answers and exits 0, starting nothing. Given any other argument, it warns
 *  that it ignored them and the daemon starts as before. With no arguments it returns null. */
export function daemonEntryArguments(args: readonly string[], info: BuildInfo = BUILD_INFO): DaemonEntryAnswer | null {
  if (args.length === 0) return null;
  if (args.some((arg) => arg === "-h" || arg === "--help")) return { exit: true, stdout: DAEMON_ENTRY_HELP };
  if (args.some((arg) => arg === "-V" || arg === "--version")) return { exit: true, stdout: `${entryVersion(info)}\n` };
  return {
    exit: false,
    stderr: `[openrig] The daemon entry takes no arguments and ignored ${args.map((arg) => JSON.stringify(arg)).join(" ")}. `
      + "It is starting with the configuration its environment gives it (OPENRIG_HOME, OPENRIG_PORT, OPENRIG_DB and "
      + "the others). The usual way to start a daemon is rig daemon start; see rig daemon start --help.\n",
  };
}
