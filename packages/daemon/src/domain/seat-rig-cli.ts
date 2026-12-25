// Which `rig` command a running seat uses, and whether it is the daemon's own.
//
// A seat reaches the rig CLI through a link its launch puts first on the launched agent's PATH:
// `<OpenRig home>/run/seat-bin/<hash of the CLI's real path>/rig`, pointing to the real path of the CLI paired with the
// daemon that launched it (SeatLaunchEnvironment.rigBin). Only the launched agent's own environment carries that PATH
// entry. When OpenRig is upgraded to an install in another folder, seats launched afterwards get a new link, but a seat
// that keeps running keeps its old one: it runs the old CLI against the new daemon, and once the old install folder is
// removed its link points nowhere. This module reports that state. It refuses nothing and never repoints a link.
import fs from "node:fs";
import path from "node:path";
import { getOpenRigHome } from "../openrig-compat.js";
import { seatRestartInPlaceCommand } from "./active-occupant.js";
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
}

export const realSeatRigCliOps: SeatRigCliOps = {
  readlink: (file) => fs.readlinkSync(file),
  realpath: (file) => fs.realpathSync(file),
  stat: (file) => fs.statSync(file),
  lstat: (file) => fs.lstatSync(file),
  readFile: (file) => fs.readFileSync(file, "utf8"),
};

/** A running seat's rig command, compared with the daemon's own. `unknown` is never a pass: OpenRig couldn't tell. */
export type SeatRigCliState =
  | { state: "current"; cli: string; version: string | null }
  | { state: "stale"; seatCli: string; seatVersion: string | null; daemonCli: string; daemonVersion: string | null; nextStep: string }
  | { state: "broken"; seatCli: string; why: string; daemonCli: string; daemonVersion: string | null; nextStep: string }
  | { state: "unknown"; why: string };

/** Why a seat whose launch recorded no rig link reads unknown. */
export const SEAT_RIG_NOT_RECORDED = "no launch record says which rig command it was given";

/**
 * The rig link a process's own PATH leads to, from its environment: the first PATH entry that is a folder of
 * `<openrigHome>/run/seat-bin/`, and the file that folder's `rig` link points to (made absolute against the link's folder
 * when the link is relative). Null when no PATH entry is one, or when that entry's link can't be read. On Windows a seat's
 * folder holds small scripts rather than a link, so this reads null there and the seat's rig command stays unknown.
 */
export function seatRigCliFromEnv(env: Readonly<Record<string, string | undefined>> | null | undefined, openrigHome: string,
  ops: Pick<SeatRigCliOps, "readlink" | "realpath"> = realSeatRigCliOps): { link: string; cli: string } | null {
  const search = env?.PATH;
  if (!search) return null;
  const root = path.resolve(openrigHome, "run", "seat-bin");
  let realRoot: string | null = null;
  try { realRoot = ops.realpath(root); } catch { /* compare the path as written */ }
  for (const entry of search.split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    const dir = path.resolve(entry);
    const parent = path.dirname(dir);
    if (parent !== root && parent !== realRoot) continue;
    const link = path.join(dir, "rig");
    try { return { link, cli: path.resolve(dir, ops.readlink(link)) }; } catch { return null; }
  }
  return null;
}

/** The version of the OpenRig CLI whose entry file is `cliEntry`: the `version` of the nearest `package.json` above it
 *  whose `name` is `@openrig/cli`. Null when there's none to read. */
export function cliVersionAt(cliEntry: string, ops: Pick<SeatRigCliOps, "readFile"> = realSeatRigCliOps): string | null {
  let dir = path.dirname(cliEntry);
  for (let i = 0; i < 8; i++) {
    try {
      const pkg = JSON.parse(ops.readFile(path.join(dir, "package.json"))) as { name?: unknown; version?: unknown } | null;
      if (pkg?.name === "@openrig/cli") return typeof pkg.version === "string" && pkg.version ? pkg.version : null;
    } catch { /* no readable package here; keep walking up */ }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** What to run so the seat's agent starts again with the daemon's rig. An in-place restart relaunches the agent in its own
 *  pane on its own conversation, and that launch makes a fresh link to the daemon's CLI. It supports Claude Code and Codex
 *  seats; another runtime's seat is named the plain step instead. */
export function seatRigNextStep(seat: { logicalId: string; rigName: string; runtime: string | null }): string {
  return seat.runtime === "claude-code" || seat.runtime === "codex"
    ? seatRestartInPlaceCommand(seat.logicalId, seat.rigName)
    : "Relaunch this seat so its agent starts with the daemon's rig command (rig seat restart --keep-conversation restarts Claude Code and Codex seats only).";
}

export interface SeatRigCliInput {
  seat: { logicalId: string; rigName: string; runtime: string | null };
  /** The CLI the seat's rig link pointed to: recorded at its launch, or read from its running process. */
  recordedCli: string | null | undefined;
  /** The real path of the daemon's own paired CLI; null when it couldn't be found. */
  daemonCli: string | null;
  openrigHome: string;
  /** Versions already read in this pass, by CLI path, so a CLI's package is read once per pass. */
  versions?: Map<string, string | null>;
}

/**
 * The seat's rig command against the daemon's: `unknown` when nothing names the seat's CLI or the daemon's own can't be
 * found; `broken` when the CLI the seat's link points to is gone, or the link itself is; `stale` when it is another CLI
 * than the daemon's; `current` otherwise. Reads only file metadata and the CLIs' package.json files.
 */
export function seatRigCliState(input: SeatRigCliInput, ops: SeatRigCliOps = realSeatRigCliOps): SeatRigCliState {
  const { recordedCli, daemonCli } = input;
  if (!recordedCli) return { state: "unknown", why: SEAT_RIG_NOT_RECORDED };
  if (!daemonCli) return { state: "unknown", why: "the daemon's own rig command couldn't be found, so there's nothing to compare this seat's with" };
  const version = (cli: string): string | null => {
    if (!input.versions) return cliVersionAt(cli, ops);
    if (!input.versions.has(cli)) input.versions.set(cli, cliVersionAt(cli, ops));
    return input.versions.get(cli) ?? null;
  };
  const present = (file: string, read: (file: string) => unknown): boolean => { try { read(file); return true; } catch { return false; } };
  const daemon = { daemonCli, daemonVersion: version(daemonCli), nextStep: seatRigNextStep(input.seat) };
  if (!present(recordedCli, (file) => ops.stat(file))) {
    return { state: "broken", seatCli: recordedCli, why: `its rig link points to ${recordedCli}, which no longer exists`, ...daemon };
  }
  const link = seatRigLinkPath(input.openrigHome, recordedCli);
  if (!present(link, (file) => ops.lstat(file))) {
    return { state: "broken", seatCli: recordedCli, why: `its rig link ${link} no longer exists`, ...daemon };
  }
  if (recordedCli !== daemonCli) return { state: "stale", seatCli: recordedCli, seatVersion: version(recordedCli), ...daemon };
  return { state: "current", cli: daemonCli, version: daemon.daemonVersion };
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

/** The CLI that the rig link on a launched process's own PATH points to, for its launch record; null when none can be
 *  read. The caller reads the environment transiently; only this one path is kept from it. */
export function launchedRigCli(env: Readonly<Record<string, string | undefined>> | null | undefined): string | null {
  return seatRigCliFromEnv(env, daemonOpenRigHome())?.cli ?? null;
}
