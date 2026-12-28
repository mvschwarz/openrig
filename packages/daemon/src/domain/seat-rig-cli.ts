// Which `rig` command a running seat uses, and whether it is the daemon's own.
//
// A seat's agent runs the first `rig` on its own PATH. A seat launch puts a seat link first there:
// `<OpenRig home>/run/seat-bin/<hash of the CLI's real path>/rig`, pointing to the real path of the CLI paired with the
// daemon that launched it (rigBin, through SeatLaunchEnvironment.command(), or seatRigBin for a managed Claude launch, one
// with a permission mode). A managed launch by an earlier OpenRig, or one whose link couldn't be made, has the daemon's
// own PATH, so its `rig` is whatever that PATH finds first. Either way the launched agent keeps that PATH while it runs.
// When OpenRig is upgraded to an install in another folder, the new daemon points the seat links OpenRig made at its own CLI
// when it starts (seat-rig-links), so a seat it keeps running follows it. A seat whose `rig` comes from elsewhere (its own
// PATH, a launcher, or a seat link something else changed) keeps the old one: it runs the old CLI against the new daemon,
// and once the old install folder is removed its `rig` leads nowhere. This module reports that state, reading each link as
// it is now. It refuses nothing and changes nothing.
import fs from "node:fs";
import path from "node:path";
import { getOpenRigHome } from "../openrig-compat.js";
import { seatRestartInPlaceCommand } from "./active-occupant.js";
import type { LaunchRigVia } from "./claude-launch-record.js";
import { pairedRigCliPath, seatRigLinkPath } from "./seat-launch-environment.js";

/** The file system reads this module makes, so a test can supply its own. Each throws when its path can't be read. */
export interface SeatRigCliOps {
  readlink(file: string): string;
  realpath(file: string): string;
  /** Follows links: throws when the file a path leads to is gone. */
  stat(file: string): unknown;
  /** Doesn't follow links: throws when the path itself is gone. */
  lstat(file: string): unknown;
  readFile(file: string): string;
  /** Whether a path leads to a file this user may execute, as a shell's PATH lookup takes one. Nothing is run. */
  executable(file: string): boolean;
}

export const realSeatRigCliOps: SeatRigCliOps = {
  readlink: (file) => fs.readlinkSync(file),
  realpath: (file) => fs.realpathSync(file),
  stat: (file) => fs.statSync(file),
  lstat: (file) => fs.lstatSync(file),
  readFile: (file) => fs.readFileSync(file, "utf8"),
  executable: (file) => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  },
};

/** Why OpenRig can't tell a seat's rig command, for a reader that words the cause (rig doctor). */
export type SeatRigUnknownCause = "not_recorded" | "no_rig_on_path" | "launcher" | "rig_gone" | "unreadable" | "no_daemon_cli";

/** A running seat's rig command, compared with the daemon's own. `unknown` is never a pass: OpenRig couldn't tell. */
export type SeatRigCliState =
  | { state: "current"; cli: string; version: string | null }
  | { state: "stale"; seatCli: string; seatVersion: string | null; daemonCli: string; daemonVersion: string | null; nextStep: string }
  | { state: "broken"; seatCli: string; why: string; daemonCli: string; daemonVersion: string | null; nextStep: string }
  | { state: "unknown"; cause: SeatRigUnknownCause; why: string };

/** Why a seat whose launch recorded no rig command reads unknown. */
export const SEAT_RIG_NOT_RECORDED = "no launch record says which rig command it was given";

/** The `rig` a process's own PATH leads to: a seat link its launch put there, the first `rig` file on its PATH, or neither
 *  (with why). `rig` is the path the PATH lookup found; `cli` is the file it leads to. */
export type SeatRigRead =
  | { via: "seat-link"; rig: string; cli: string }
  | { via: "path"; rig: string; cli: string }
  | { via: "none"; cause: "no_rig_on_path" | "unreadable"; why: string };

/**
 * The `rig` a process runs, from its own environment: its absolute PATH entries in order, the first that has a `rig`.
 * - A folder of `<openrigHome>/run/seat-bin/` is a seat link: taken while the link is there, even when the file it points
 *   to is gone (that reads broken), and `cli` is the file the link ends at (its real path, through an alias too), or the
 *   link's target made absolute when that file is gone.
 * - Any other folder counts when its `rig` leads to an executable file, as a shell's lookup takes one (a link that leads
 *   nowhere is passed over, as the shell passes over it), and `cli` is that file's real path.
 * Nothing is executed. A relative or empty PATH entry before any `rig` reads none (unreadable): a shell looks it up from
 * the process's own folder, which isn't read here, so a later `rig` can't be taken for the one it runs. On Windows a
 * seat's `rig` is a small script rather than a link, so this reads none there and the seat's rig command stays unknown.
 */
export function seatRigCliFromEnv(env: Readonly<Record<string, string | undefined>> | null | undefined, openrigHome: string,
  ops: Pick<SeatRigCliOps, "readlink" | "realpath" | "executable"> = realSeatRigCliOps, platform: NodeJS.Platform = process.platform): SeatRigRead {
  if (platform === "win32") return { via: "none", cause: "unreadable", why: "OpenRig doesn't read a seat's rig command on Windows" };
  const search = env?.PATH;
  if (!search) return { via: "none", cause: "no_rig_on_path", why: "no rig on its PATH (its environment has no PATH)" };
  const root = path.resolve(openrigHome, "run", "seat-bin");
  let realRoot: string | null = null;
  try { realRoot = ops.realpath(root); } catch { /* compare the path as written */ }
  for (const entry of search.split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) {
      return { via: "none", cause: "unreadable",
        why: `its PATH has ${entry ? `a relative entry (${entry})` : "an empty entry"} before any rig, which its shell looks up from its own folder, so OpenRig can't tell which rig it runs` };
    }
    const dir = path.resolve(entry);
    const rig = path.join(dir, "rig");
    const parent = path.dirname(dir);
    if (parent === root || parent === realRoot) {
      // Not a link (someone put a file there): read it below as the shell runs it.
      let target: string | undefined;
      try { target = path.resolve(dir, ops.readlink(rig)); } catch { /* read below */ }
      if (target !== undefined) {
        // The file it ends at, through an alias too, so a launch records the CLI itself; a target that's gone is kept as
        // written, and the seat's rig reads broken.
        try { return { via: "seat-link", rig, cli: ops.realpath(target) }; } catch { return { via: "seat-link", rig, cli: target }; }
      }
    }
    if (!ops.executable(rig)) continue;
    try { return { via: "path", rig, cli: ops.realpath(rig) }; }
    catch { return { via: "none", cause: "unreadable", why: `its rig at ${rig} couldn't be followed to a file` }; }
  }
  return { via: "none", cause: "no_rig_on_path", why: "no rig on its PATH" };
}

/** What a launch record keeps of a read: the CLI's real path, how it was found, and the `rig` it found (a seat link's own
 *  path too: the daemon's start may have pointed a link made for one CLI at another, so the path isn't named for its target). */
export function launchRigOf(read: SeatRigRead): { rigCli: string; rigVia: LaunchRigVia; rigPath?: string } | null {
  if (read.via === "none") return null;
  return { rigCli: read.cli, rigVia: read.via, rigPath: read.rig };
}

/** The `@openrig/cli` package a file is in: the nearest `package.json` above it named `@openrig/cli`, its version, and the
 *  entry file its `bin.rig` names (null when it names none). */
export interface OpenrigCliPackage { dir: string; version: string | null; entry: string | null }

export function openrigCliPackageOf(file: string, ops: Pick<SeatRigCliOps, "readFile"> = realSeatRigCliOps): OpenrigCliPackage | null {
  let dir = path.dirname(file);
  for (let i = 0; i < 8; i++) {
    try {
      const pkg = JSON.parse(ops.readFile(path.join(dir, "package.json"))) as { name?: unknown; version?: unknown; bin?: { rig?: unknown } | unknown } | null;
      if (pkg?.name === "@openrig/cli") {
        const bin = pkg.bin && typeof pkg.bin === "object" ? (pkg.bin as { rig?: unknown }).rig : undefined;
        return { dir, version: typeof pkg.version === "string" && pkg.version ? pkg.version : null, entry: typeof bin === "string" && bin ? path.resolve(dir, bin) : null };
      }
    } catch { /* no readable package here; keep walking up */ }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** The version of the OpenRig CLI whose entry file is `cliEntry`; null when it isn't in an `@openrig/cli` package. */
export function cliVersionAt(cliEntry: string, ops: Pick<SeatRigCliOps, "readFile"> = realSeatRigCliOps): string | null {
  return openrigCliPackageOf(cliEntry, ops)?.version ?? null;
}

/** What to run so the seat's agent starts again with the daemon's rig. An in-place restart relaunches the agent in its own
 *  pane on its own conversation with the launch the daemon gives it now. It supports Claude Code and Codex seats; another
 *  runtime's seat is named the plain step instead. `--restart-anyway`: a Claude restart's plan doesn't count a changed rig
 *  command, so without it a seat with nothing else to change returns nothing_to_change unrestarted. A Codex restart
 *  restarts either way and ignores it. */
export function seatRigNextStep(seat: { logicalId: string; rigName: string; runtime: string | null }): string {
  return seat.runtime === "claude-code" || seat.runtime === "codex"
    ? `${seatRestartInPlaceCommand(seat.logicalId, seat.rigName)} --restart-anyway`
    : "Relaunch this seat so its agent starts with the daemon's rig command (rig seat restart --keep-conversation restarts Claude Code and Codex seats only).";
}

export interface SeatRigCliInput {
  seat: { logicalId: string; rigName: string; runtime: string | null };
  /** The seat's rig as its launch recorded it, or as its running process's PATH shows it now: the CLI's real path, how it
   *  was found (absent: a seat link, as every record before PATH lookups were kept), and the `rig` found (absent for a seat
   *  link a launch recorded: the one in the folder named for that CLI). */
  launchRig: { rigCli: string; rigVia?: LaunchRigVia; rigPath?: string } | null | undefined;
  /** The real path of the daemon's own paired CLI; null when it couldn't be found. */
  daemonCli: string | null;
  openrigHome: string;
  /** Packages already read in this pass, by file, so each is read once per pass. */
  packages?: Map<string, OpenrigCliPackage | null>;
}

/**
 * The seat's rig command against the daemon's:
 * - `unknown` when nothing names the seat's rig, the daemon's own can't be found, a PATH `rig` recorded at the launch no
 *   longer leads to a file it can run, or the seat's rig isn't an OpenRig CLI (a launcher such as a wrapper script, which
 *   OpenRig can't follow to a version);
 * - `broken` when a seat link's target is gone or no longer an executable file, or the seat link itself is gone;
 * - `stale` when it is another OpenRig CLI than the daemon's, `current` when it is the daemon's.
 * Real paths are compared only when both are OpenRig CLIs. Reads only file metadata and the CLIs' package.json files.
 */
export function seatRigCliState(input: SeatRigCliInput, ops: SeatRigCliOps = realSeatRigCliOps): SeatRigCliState {
  const { launchRig, daemonCli } = input;
  if (!launchRig) return { state: "unknown", cause: "not_recorded", why: SEAT_RIG_NOT_RECORDED };
  const packageOf = (file: string): OpenrigCliPackage | null => {
    if (!input.packages) return openrigCliPackageOf(file, ops);
    if (!input.packages.has(file)) input.packages.set(file, openrigCliPackageOf(file, ops));
    return input.packages.get(file) ?? null;
  };
  const sameFile = (a: string, b: string): boolean => { if (a === b) return true; try { return ops.realpath(a) === b; } catch { return false; } };
  const present = (file: string, read: (file: string) => unknown): boolean => { try { read(file); return true; } catch { return false; } };
  const daemonPackage = daemonCli ? packageOf(daemonCli) : null;
  if (!daemonCli || !daemonPackage) {
    return { state: "unknown", cause: "no_daemon_cli", why: "the daemon's own rig command couldn't be found, so there's nothing to compare this seat's with" };
  }
  const daemon = { daemonCli, daemonVersion: daemonPackage.version, nextStep: seatRigNextStep(input.seat) };
  let seatCli: string;
  let seatPackage: OpenrigCliPackage | null;
  if (launchRig.rigVia === "path") {
    // The `rig` the launch's PATH lookup found, followed again: a link repointed since leads to its new file. It is still
    // that launch's lookup, not a new one: a `rig` added since to an earlier folder on the seat's PATH would come first,
    // which only a read of the seat's own PATH shows (rig doctor reads it).
    const rig = launchRig.rigPath ?? launchRig.rigCli;
    try { seatCli = ops.realpath(rig); } catch {
      return { state: "unknown", cause: "rig_gone", why: `the rig its PATH found at its launch (${rig}) no longer leads to a file, so its shell may find another one now` };
    }
    // A shell passes over a `rig` it can't execute, as the launch's lookup did.
    if (!ops.executable(rig)) {
      return { state: "unknown", cause: "rig_gone", why: `the rig its PATH found at its launch (${rig}) is no longer a file it can run, so its shell may find another one now` };
    }
    seatPackage = packageOf(seatCli);
    // A `rig` someone put on PATH counts only when it is an OpenRig CLI's own entry file: a wrapper script that runs the
    // real one names no version OpenRig can read.
    if (!seatPackage?.entry || !sameFile(seatPackage.entry, seatCli)) {
      return { state: "unknown", cause: "launcher", why: `its rig is a launcher OpenRig can't follow (${rig === seatCli ? rig : `${rig}, which leads to ${seatCli}`})` };
    }
  } else {
    // The link its launch made (the one read, or the one in the folder named for the CLI the launch recorded), read as it is
    // now: the home's daemon points the links OpenRig made at its own CLI when it starts, so where it leads can differ from
    // that record.
    const link = launchRig.rigPath ?? seatRigLinkPath(input.openrigHome, launchRig.rigCli);
    if (!present(link, (file) => ops.lstat(file))) {
      return { state: "broken", seatCli: launchRig.rigCli, why: `its rig link ${link} no longer exists`, ...daemon };
    }
    let target: string;
    try { target = ops.readlink(link); } catch {
      // Something other than a link is there now: what the seat runs isn't the CLI its launch recorded.
      return ops.executable(link)
        ? { state: "unknown", cause: "launcher", why: `its rig at ${link} is no longer OpenRig's link, so OpenRig can't follow it to a version` }
        : { state: "broken", seatCli: link, why: `its rig at ${link} is no longer a link or a file it can run`, ...daemon };
    }
    seatCli = path.resolve(path.dirname(link), target);
    if (!present(seatCli, (file) => ops.stat(file))) {
      return { state: "broken", seatCli, why: `its rig link points to ${seatCli}, which no longer exists`, ...daemon };
    }
    // The file the link ends at, through any further links (an alias to a CLI), as the shell runs it.
    try { seatCli = ops.realpath(seatCli); } catch {
      return { state: "broken", seatCli, why: `its rig link points to ${seatCli}, which no longer exists`, ...daemon };
    }
    // A launch makes the link only to an executable file; one that no longer is can't run through it.
    if (!ops.executable(seatCli)) {
      return { state: "broken", seatCli, why: `its rig link points to ${seatCli}, which is no longer an executable file`, ...daemon };
    }
    // A link to the daemon's own CLI is current. Another file counts as an OpenRig CLI only when it is a package's own rig
    // entry, as on PATH: a wrapper put in a package's folder names no version of what the seat runs.
    seatPackage = packageOf(seatCli);
    if (!seatPackage || (seatCli !== daemonCli && (!seatPackage.entry || !sameFile(seatPackage.entry, seatCli)))) {
      return { state: "unknown", cause: "launcher", why: `its rig is a launcher OpenRig can't follow (${seatCli})` };
    }
  }
  if (seatCli !== daemonCli) return { state: "stale", seatCli, seatVersion: seatPackage.version, ...daemon };
  return { state: "current", cli: daemonCli, version: daemonPackage.version };
}

/** The daemon's side of the comparison: the real path of its paired CLI (null when there's none) and its OpenRig home. */
export interface DaemonRigCli { cli: string | null; openrigHome: string }

let daemonRigCliForTest: DaemonRigCli | null = null;

/** The OpenRig home the daemon's launches make seats' rig links in. */
export function daemonOpenRigHome(): string {
  return daemonRigCliForTest?.openrigHome ?? path.resolve(getOpenRigHome());
}

/** The daemon's paired CLI and OpenRig home, read now. */
export function daemonRigCli(): DaemonRigCli {
  return daemonRigCliForTest ?? { cli: pairedRigCliPath(), openrigHome: daemonOpenRigHome() };
}

/** Tests only: what daemonRigCli and daemonOpenRigHome return; no argument puts the real reads back. */
export function setDaemonRigCliForTest(value: DaemonRigCli | null = null): void {
  daemonRigCliForTest = value;
}

/** What a launch record keeps of the `rig` a launched process's own PATH leads to; null when it leads to none that can be
 *  read. The caller reads the environment transiently; only these paths are kept from it. */
export function launchedRigRecord(env: Readonly<Record<string, string | undefined>> | null | undefined): { rigCli: string; rigVia: LaunchRigVia; rigPath?: string } | null {
  return env ? launchRigOf(seatRigCliFromEnv(env, daemonOpenRigHome())) : null;
}
