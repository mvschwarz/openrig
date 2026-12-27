// The rig links in an OpenRig home's `run/seat-bin`. A seat launch puts one folder per CLI first on the seat's PATH, named
// for the sha256 of that CLI's real path and holding only a `rig` link to it (rigBin in seat-launch-environment). A running
// seat's PATH names that folder for as long as its agent runs. So when the home's daemon moves to an install in another
// folder, pointing those links at the daemon's CLI is what moves the seats it keeps running onto that CLI at their next
// `rig` call, without a restart. The daemon does it when it starts (pointSeatRigLinks), a launch does it for its own folder,
// and `rig daemon rig-links --point-to` does it for a rollback to a release that doesn't.
//
// Only a link OpenRig can positively identify as its own is changed (ownedSeatRigLink):
//  - the folder's name is the 64 hex characters OpenRig gives these folders, and the folder holds nothing but `rig`;
//  - `rig` is a symbolic link to an absolute path;
//  - and either the folder's name is the sha256 of that path (a launch made it for that CLI and it hasn't changed since),
//    or this home's record says OpenRig pointed it there.
// Anything else (an extra file, a `rig` that is a file, a link someone changed) is left as it is and named. The folder
// stays rig-only throughout: the new link is made beside the folders and renamed over `rig` in one step, so a seat's call
// never meets a missing `rig` and an earlier release's own rig-only check still reads the folder as its. No file is
// removed. On Windows these folders hold small scripts rather than links, and nothing is changed there.
import fs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

/** The file system calls this module makes, so a test can supply its own. Each throws when it fails. */
export interface SeatRigLinkOps {
  readdir(dir: string): string[];
  lstat(file: string): { isSymbolicLink(): boolean; isDirectory(): boolean };
  readlink(file: string): string;
  symlink(target: string, file: string): void;
  rename(from: string, to: string): void;
  unlink(file: string): void;
  readFile(file: string): string;
  writeFile(file: string, data: string): void;
}

export const realSeatRigLinkOps: SeatRigLinkOps = {
  readdir: (dir) => fs.readdirSync(dir),
  lstat: (file) => fs.lstatSync(file),
  readlink: (file) => fs.readlinkSync(file),
  symlink: (target, file) => fs.symlinkSync(target, file),
  rename: (from, to) => fs.renameSync(from, to),
  unlink: (file) => fs.unlinkSync(file),
  readFile: (file) => fs.readFileSync(file, "utf8"),
  writeFile: (file, data) => fs.writeFileSync(file, data),
};

/** What happened to one seat rig folder: already the CLI, pointed at it, left as it was (not OpenRig's to change), or not
 *  pointed because a write failed. */
export type SeatRigLinkResult =
  | { folder: string; outcome: "current"; cli: string }
  | { folder: string; outcome: "pointed"; from: string; to: string }
  | { folder: string; outcome: "kept"; why: string }
  | { folder: string; outcome: "failed"; why: string };

/** The record of the links OpenRig pointed at a CLI other than the one their folder is named for, by folder name. It sits
 *  beside `seat-bin`, not in a folder, so every folder stays rig-only. */
export function seatRigLinksRecordPath(home: string): string {
  return path.join(home, "run", "seat-bin-links.json");
}

const FOLDER_NAME = /^[0-9a-f]{64}$/;
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Whether `folder` is a seat rig folder OpenRig can positively identify as its own, and where its link leads; else why not. */
export function ownedSeatRigLink(folder: string, pointed: Readonly<Record<string, string>>,
  ops: SeatRigLinkOps = realSeatRigLinkOps): { ok: true; target: string } | { ok: false; why: string } {
  const name = path.basename(folder);
  if (!FOLDER_NAME.test(name)) return { ok: false, why: "its name isn't one OpenRig gives a seat rig folder" };
  let entries: string[];
  try { entries = ops.readdir(folder); } catch { return { ok: false, why: "it can't be read" }; }
  if (!entries.includes("rig")) return { ok: false, why: "it has no rig" };
  const others = entries.filter((entry) => entry !== "rig").sort();
  if (others.length > 0) return { ok: false, why: `it holds ${others.join(", ")} besides rig` };
  const link = path.join(folder, "rig");
  let target: string;
  try {
    if (!ops.lstat(link).isSymbolicLink()) return { ok: false, why: "its rig isn't a link" };
    target = ops.readlink(link);
  } catch { return { ok: false, why: "its rig can't be read" }; }
  if (!path.isAbsolute(target)) return { ok: false, why: "its rig link names a relative path" };
  if (sha256(target) === name || pointed[name] === target) return { ok: true, target };
  return { ok: false, why: "its rig link was changed by something other than OpenRig" };
}

/** The folders OpenRig pointed elsewhere, from the home's record; empty when there's none or it can't be read (those links
 *  then read as changed by something else, and are left as they are). */
/** Where OpenRig pointed links, from its record. `unreadable` says why a record that exists can't be used: it's then left
 *  as it is, so no entry in it is lost, and the links it names read as someone else's until it can be read. */
function readPointed(home: string, ops: SeatRigLinkOps): { pointed: Record<string, string>; unreadable?: string } {
  let text: string;
  try { text = ops.readFile(seatRigLinksRecordPath(home)); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { pointed: {} } : { pointed: {}, unreadable: (error as Error).message };
  }
  try {
    const record = JSON.parse(text) as { version?: unknown; pointed?: unknown };
    if (record?.version !== 1 || !record.pointed || typeof record.pointed !== "object") return { pointed: {}, unreadable: "it isn't a record OpenRig wrote" };
    return { pointed: Object.fromEntries(Object.entries(record.pointed as Record<string, unknown>)
      .filter((entry): entry is [string, string] => FOLDER_NAME.test(entry[0]) && typeof entry[1] === "string")) };
  } catch (error) { return { pointed: {}, unreadable: (error as Error).message }; }
}

/** A unique name beside `seat-bin` for a link or record being made, then renamed into place. */
function scratchPath(home: string, what: string): string {
  return path.join(home, "run", `.${what}-${process.pid}-${randomBytes(6).toString("hex")}`);
}

/**
 * Point every seat rig link in `home` that OpenRig can identify as its own at `cli` (a real path), or only the one in folder
 * `only`. A link already leading there is left as it is. The record of where OpenRig pointed links is written first, so a
 * link it points is never left unidentifiable: when the record can't be written, nothing is pointed that needs it.
 * Returns one result per folder, in name order. Nothing on Windows.
 */
export function pointSeatRigLinks(home: string, cli: string,
  opts: { only?: string; ops?: SeatRigLinkOps; platform?: NodeJS.Platform } = {}): SeatRigLinkResult[] {
  if ((opts.platform ?? process.platform) === "win32") return [];
  const ops = opts.ops ?? realSeatRigLinkOps;
  const root = path.join(home, "run", "seat-bin");
  let names: string[];
  try { names = ops.readdir(root).sort(); } catch { return []; }
  if (opts.only) {
    const only = path.resolve(opts.only);
    names = names.filter((name) => path.join(root, name) === only);
  }
  const { pointed, unreadable } = readPointed(home, ops);
  const results: SeatRigLinkResult[] = [];
  const toPoint: Array<{ folder: string; name: string; from: string }> = [];
  for (const name of names) {
    const folder = path.join(root, name);
    try { if (!ops.lstat(folder).isDirectory()) continue; } catch { continue; }
    const owned = ownedSeatRigLink(folder, pointed, ops);
    if (!owned.ok) results.push({ folder, outcome: "kept", why: owned.why });
    else if (owned.target === cli) results.push({ folder, outcome: "current", cli });
    else toPoint.push({ folder, name, from: owned.target });
  }
  if (toPoint.length > 0) {
    // The record first: every link about to be pointed at a CLI its folder isn't named for gets its entry, and one pointed
    // home loses it. Entries for folders that are gone are dropped.
    const next: Record<string, string> = { ...pointed };
    if (!opts.only) for (const name of Object.keys(next)) if (!names.includes(name)) delete next[name];
    for (const { name } of toPoint) {
      if (sha256(cli) === name) delete next[name];
      else next[name] = cli;
    }
    // Why a link that needs an entry in the record isn't pointed, when the record can't take one.
    let recordProblem: string | undefined;
    if (unreadable) recordProblem = `the record of links OpenRig points can't be read (${unreadable}), so it was left as it is`;
    else if (JSON.stringify(next) !== JSON.stringify(pointed)) {
      const scratch = scratchPath(home, "seat-bin-links");
      try {
        ops.writeFile(scratch, `${JSON.stringify({ version: 1, pointed: next }, null, 2)}\n`);
        ops.rename(scratch, seatRigLinksRecordPath(home));
      } catch (error) {
        recordProblem = `the record of links OpenRig points couldn't be written (${(error as Error).message})`;
        try { ops.unlink(scratch); } catch { /* never made */ }
      }
    }
    for (const { folder, name, from } of toPoint) {
      if (recordProblem && sha256(cli) !== name) {
        results.push({ folder, outcome: "failed", why: recordProblem });
        continue;
      }
      const link = path.join(folder, "rig");
      const scratch = scratchPath(home, "seat-rig");
      try {
        ops.symlink(cli, scratch);
        ops.rename(scratch, link);
      } catch (error) {
        try { ops.unlink(scratch); } catch { /* never made, or already renamed */ }
        results.push({ folder, outcome: "failed", why: `its rig link couldn't be replaced (${(error as Error).message})` });
        continue;
      }
      let now: string | undefined;
      try { now = ops.readlink(link); } catch { /* reported below */ }
      results.push(now === cli ? { folder, outcome: "pointed", from, to: cli }
        : { folder, outcome: "failed", why: "its rig link didn't lead to the CLI after it was replaced" });
    }
  }
  return results.sort((a, b) => a.folder.localeCompare(b.folder));
}

/** Every seat rig folder in `home`, in name order: where its `rig` leads (null when it has no readable link) and whether
 *  OpenRig can change it, with why not. Nothing is written. Empty on Windows. */
export function listSeatRigLinks(home: string, opts: { ops?: SeatRigLinkOps; platform?: NodeJS.Platform } = {}):
  Array<{ folder: string; target: string | null; owned: boolean; why?: string }> {
  if ((opts.platform ?? process.platform) === "win32") return [];
  const ops = opts.ops ?? realSeatRigLinkOps;
  const root = path.join(home, "run", "seat-bin");
  let names: string[];
  try { names = ops.readdir(root).sort(); } catch { return []; }
  const { pointed } = readPointed(home, ops);
  return names.flatMap((name) => {
    const folder = path.join(root, name);
    try { if (!ops.lstat(folder).isDirectory()) return []; } catch { return []; }
    let target: string | null = null;
    try { target = ops.readlink(path.join(folder, "rig")); } catch { /* not a readable link */ }
    const owned = ownedSeatRigLink(folder, pointed, ops);
    return [owned.ok ? { folder, target, owned: true } : { folder, target, owned: false, why: owned.why }];
  });
}

/** The real path of the rig entry file of the OpenRig CLI at `given`: its package folder (the one whose package.json is
 *  named `@openrig/cli`), or that entry file itself. Null when `given` is neither, so nothing is pointed at another file. */
export function openrigCliEntry(given: string): string | null {
  let real: string;
  try { real = fs.realpathSync(given); } catch { return null; }
  const entryOf = (dir: string): string | null => {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown; bin?: unknown };
      const rig = pkg?.name === "@openrig/cli" && pkg.bin && typeof pkg.bin === "object" ? (pkg.bin as { rig?: unknown }).rig : undefined;
      return typeof rig === "string" && rig ? fs.realpathSync(path.resolve(dir, rig)) : null;
    } catch { return null; }
  };
  let isDir = false;
  try { isDir = fs.statSync(real).isDirectory(); } catch { return null; }
  if (isDir) return entryOf(real);
  for (let dir = path.dirname(real), i = 0; i < 8; i++) {
    const entry = entryOf(dir);
    if (entry !== null) return entry === real ? real : null;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** One line per folder that wasn't already current, for a log or a command's output; empty when every link was current. */
export function seatRigLinkLines(results: readonly SeatRigLinkResult[]): string[] {
  return results.flatMap((result) => {
    if (result.outcome === "pointed") return [`pointed ${result.folder}/rig at ${result.to} (it led to ${result.from})`];
    if (result.outcome === "kept") return [`left ${result.folder} as it is: ${result.why}`];
    if (result.outcome === "failed") return [`couldn't point ${result.folder}/rig: ${result.why}`];
    return [];
  });
}
