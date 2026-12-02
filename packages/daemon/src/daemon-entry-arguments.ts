import { BUILD_INFO, type BuildInfo } from "./build-info.js";

/** EX_USAGE (sysexits.h): the entry was given an argument it doesn't take. */
export const DAEMON_ENTRY_USAGE_EXIT_CODE = 64;

export const DAEMON_ENTRY_HELP = `Usage: node <daemon>/dist/index.js

The OpenRig daemon entry. Running it starts a daemon: it opens and migrates the database of
its OpenRig home and starts the daemon's services. rig daemon start runs it, and so does a
supervisor (systemd, launchd) with the daemon in the foreground.

It takes no arguments. Its environment sets it up: OPENRIG_HOME, OPENRIG_PORT, OPENRIG_DB,
OPENRIG_BIND_HOST and the others rig daemon start passes. For the options, run
rig daemon start --help.

  -h, --help     print this and exit, starting nothing
  -V, --version  print the build's version and exit, starting nothing
`;

export interface DaemonEntryAnswer {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

function entryVersion(info: BuildInfo): string {
  if (!info.commit) return "unstamped development build";
  const short = info.commit.slice(0, 8);
  const semver = info.semver ?? "unknown version";
  return info.dirty ? `${semver} (${short}, dirty)` : `${semver} (${short})`;
}

/** The entry reads no arguments, so before this a help or version request, or a --db or --port meant for
 *  rig daemon start, was ignored and a daemon started on the home's own database. Asked for help or a version, the
 *  entry answers and exits; given any other argument, it exits with EX_USAGE. Either way it starts no daemon and
 *  opens no database. With no arguments it returns null, and the daemon starts as before. */
export function daemonEntryArguments(args: readonly string[], info: BuildInfo = BUILD_INFO): DaemonEntryAnswer | null {
  if (args.length === 0) return null;
  if (args.some((arg) => arg === "-h" || arg === "--help")) return { exitCode: 0, stdout: DAEMON_ENTRY_HELP };
  if (args.some((arg) => arg === "-V" || arg === "--version")) return { exitCode: 0, stdout: `${entryVersion(info)}\n` };
  return {
    exitCode: DAEMON_ENTRY_USAGE_EXIT_CODE,
    stderr: `The OpenRig daemon entry takes no arguments (got ${JSON.stringify(args[0])}); nothing was started. `
      + "Start a daemon with rig daemon start, whose --help lists its options, or run this with --help.\n",
  };
}
