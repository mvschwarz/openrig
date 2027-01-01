// Which OpenRig the running daemon is, beside the one installed (what `rig --version` prints), for `rig daemon status` and
// `rig status --json`. The daemon's version is the build stamp its /healthz reports (every packaged daemon since 0.4.4),
// which status already reads; a daemon that reports none is unknown, never guessed.
import { BUILD_INFO } from "./build-info.js";
import { CLI_SEMVER, formatCliVersion } from "./version.js";
import { SEMVER, type DaemonBuild } from "./daemon-lifecycle.js";
import type { StartupRegistration } from "./daemon-startup.js";
import { DAEMON_RESTART_HINT } from "./daemon-restart-hint.js";

export interface InstalledBuild { semver: string; commit: string | null; dirty: boolean | null }

const INSTALLED: InstalledBuild = { semver: CLI_SEMVER, commit: BUILD_INFO.commit, dirty: BUILD_INFO.dirty };

export interface RunningVersion {
  /** As `rig --version` prints it. */
  installed: string;
  /** The daemon's, in the same form; null when it didn't report one. */
  daemon: string | null;
  /** null when it can't be told: the daemon reported no version, or only one side is a stamped build. */
  same: boolean | null;
}

const shown = (semver: string, commit: string | null | undefined, dirty: boolean | null | undefined) =>
  formatCliVersion(semver, { semver, commit: commit ?? null, dirty: dirty ?? null, builtAt: null });

/** The same version and commit is the same build (a shorter commit matches a longer one it begins, as the TUI's check does). */
export function runningVersion(daemon: DaemonBuild | undefined, installed: InstalledBuild = INSTALLED): RunningVersion {
  const mine = shown(installed.semver, installed.commit, installed.dirty);
  if (!daemon) return { installed: mine, daemon: null, same: null };
  const theirs = shown(daemon.semver, daemon.commit, daemon.dirty);
  if (daemon.semver !== installed.semver) return { installed: mine, daemon: theirs, same: false };
  if (!daemon.commit || !installed.commit) return { installed: mine, daemon: theirs, same: daemon.commit || installed.commit ? null : true };
  return { installed: mine, daemon: theirs, same: daemon.commit.startsWith(installed.commit) || installed.commit.startsWith(daemon.commit) };
}

/** Semver precedence: above 0 when `a` is the newer, 0 when they're equal (build metadata aside), null when either isn't
 *  a semantic version. */
export function compareSemver(a: string, b: string): number | null {
  // Exact integers: a numeric identifier past Number's safe range still orders right.
  const byNumber = (m: string, n: string) => { const d = BigInt(m) - BigInt(n); return d > 0n ? 1 : d < 0n ? -1 : 0; };
  const x = SEMVER.exec(a);
  const y = SEMVER.exec(b);
  if (!x || !y) return null;
  for (let i = 1; i <= 3; i++) if (byNumber(x[i]!, y[i]!) !== 0) return byNumber(x[i]!, y[i]!);
  const [xPre, yPre] = [x[4], y[4]];
  if (xPre === yPre) return 0;
  if (xPre === undefined) return 1;
  if (yPre === undefined) return -1;
  const [p, q] = [xPre.split("."), yPre.split(".")];
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    if (p[i] === q[i]) continue;
    const [pn, qn] = [/^\d+$/.test(p[i]!), /^\d+$/.test(q[i]!)];
    if (pn && qn) return byNumber(p[i]!, q[i]!);
    if (pn !== qn) return pn ? -1 : 1;
    return p[i]! < q[i]! ? -1 : 1;
  }
  return p.length - q.length;
}

export interface FinishContext {
  /** This machine runs the daemon read (its state file, or a local OPENRIG_URL that restart doesn't refuse as another
   *  daemon than this home's record), so a restart from here replaces it. */
  local: boolean;
  /** This home's login registration (rig daemon startup), when it was read. */
  registration?: Pick<StartupRegistration, "manager" | "registered" | "matches">;
  /** Status's reason a restart may refuse to stop this daemon (DaemonStatus.restartMayRefuse), when there is one. */
  restartMayRefuse?: "no-record" | "pid-unseen";
}

/** What to do when `rig daemon restart` refuses to stop the daemon, said beside the restart advice when it may. */
function ifRestartRefuses(reason: FinishContext["restartMayRefuse"]): string {
  if (reason === "pid-unseen") return " It may refuse here: this shell can't see the daemon's process, so it stops it only through a service manager that runs it. If it refuses (nothing is stopped), run it from a shell that can see that process.";
  if (reason === "no-record") return " It may refuse here: this home has no record of the running daemon (only its address answered), so it stops it only once it's shown to be this home's. If it refuses (nothing is stopped), stop the daemon where it was started, then run `rig daemon start`.";
  return "";
}

/** The lines `rig daemon status` prints under a running daemon. Only a local daemon older than the installed version gets
 *  restart advice: a restart could replace a newer one with the older, and one elsewhere isn't this install's to restart. */
export function runningVersionLines(daemon: DaemonBuild | undefined, context: FinishContext, installed: InstalledBuild = INSTALLED): string[] {
  const version = runningVersion(daemon, installed);
  if (version.daemon === null) return [`  Version: unknown (the daemon didn't report it); the installed version is ${version.installed}`];
  if (version.same) return [`  Version: ${version.daemon}, the same as the installed version`];
  const order = version.same === false && context.local ? compareSemver(installed.semver, daemon!.semver) : null;
  // `rig daemon restart` goes through the OS manager when it runs the daemon, and the manager starts what its registration
  // records. So a restart starts the installed version only when nothing is registered or the registration matches this install.
  const { registration } = context;
  const startsInstalled = registration !== undefined && (!registration.registered || registration.matches?.verdict === "yes");
  if (order !== null && order < 0) {
    return [`  Version: the daemon runs ${version.daemon}, newer than the installed version, ${version.installed}${startsInstalled ? ": a restart would start the older one" : ""}.`];
  }
  if (order === null || order === 0) return [`  Version: the daemon runs ${version.daemon}; the installed version is ${version.installed}`];
  const behind = `  Version: the daemon runs ${version.daemon}, but the installed version is ${version.installed}: the daemon hasn't been restarted since the upgrade.`;
  const refuses = ifRestartRefuses(context.restartMayRefuse);
  if (startsInstalled) return [behind, `  Finish the upgrade with: ${DAEMON_RESTART_HINT}; the seats keep running.${refuses}`];
  // A registration that doesn't match this install would restart what it records, so `rig daemon startup on` updates it to
  // this install and restarts the daemon through it.
  const kind = registration?.manager === "launchd" ? "launchd agent" : "systemd user unit";
  if (registration?.manager && registration.matches?.verdict === "no") {
    return [behind, `  Finish the upgrade with: \`rig daemon startup on\`, which updates the ${kind} to this install and restarts the daemon through it; the seats keep running.`];
  }
  // Whether the registration matches this install, or the registration itself, couldn't be read: a restart may start the
  // older one again, so the line names the restart without promising it finishes the upgrade, and what to run if it doesn't.
  const named = registration?.manager ? `this home's ${kind}` : "this home's login registration";
  return [behind, `  Restart it with: ${DAEMON_RESTART_HINT}; the seats keep running. Whether ${named} starts this install couldn't be read: `
    + `if the daemon still runs ${version.daemon} after the restart, run \`rig daemon startup on\`, which updates it to this install and restarts the daemon through it.${refuses}`];
}

/** The line `rig daemon status` prints when the daemon isn't running. */
export function installedVersionLine(installed: InstalledBuild = INSTALLED): string {
  return `  Installed version: ${runningVersion(undefined, installed).installed}`;
}
