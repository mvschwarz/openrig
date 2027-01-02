// #3766 slice 03 — which Claude a seat's installation launches, and what it was at the launch.
//
// "Installed version" is the version this seat's installation and launcher select, not the newest release or whichever
// `claude` leads the daemon's own PATH. The launcher (a native installer's stable symlink, an npm bin link, a custom
// wrapper) is kept apart from the file it selects: npm replaces that file in place, and the native installer repoints
// its symlink at a new version directory while the old one still exists, so reopening the old file keeps the old version.
// A launch records its launcher, the file it selected and that file's version then; nothing later can recover the version
// of a file that has since been replaced. A launch that names only the selected file (a native version file, or nothing
// but the OS's name for the running file) records no launcher: a restart can't then see an update, and says so.
//
// Recorded on: startNode's launch (classic, managed, pod-aware restore, fork) and an in-place restart's relaunch. Not
// recorded (yet): a handover's successor launch and a legacy (pod-less) node's restore; their seats' running version is
// unknown to a later restart.
import fs from "node:fs";
import nodePath from "node:path";
import { fileStartsWithShebang } from "./claude-managed-launch.js";
import { readPlatformEnv } from "./platform-env.js";
import { findWindowsExecutable, resolveWindowsCommand } from "./windows-command.js";

export interface ClaudeLaunchRecord {
  /** The launched Claude: the record applies to this process only. */
  pid: number;
  startedAt: string;
  /** The installation's launcher: the path the launch named, or the launch's `claude` looked up on its own PATH. */
  launcher: string | null;
  /** How the launcher was established, in words. */
  launcherHow: string;
  /** The launcher was reconstructed from a running Claude (its command line and PATH), not named by a launch. */
  launcherReconstructed?: boolean;
  /** A classic launch's pane shell looked `claude` up and found this kind of thing: a file (the launcher), or an alias or
   *  function, which only that shell can run again. Absent when the shell's lookup wasn't recorded. */
  paneShell?: "path" | "alias" | "function";
  /** The file the launcher selected at the launch. */
  executable: string | null;
  /** `<executable> --version`, read at the launch; null when it couldn't be read, or when the file couldn't be shown to be
   *  the one the process runs, unchanged since it started (`versionNote` says which). */
  version: string | null;
  versionNote?: string;
  /** Which path recorded it: a startup launch (classic, managed, restore, fork) or an in-place restart's relaunch. */
  by: "startup" | "restart_in_place";
  recordedAt: string;
  /** The real path of the OpenRig CLI this process's `rig` led to, read from the process's own environment
   *  (seat-rig-cli.ts): what `rig ps --nodes` and `rig doctor` compare with the daemon's own CLI. Absent when it couldn't
   *  be read, or for a launch recorded before this was kept. */
  rigCli?: string;
  /** How `rigCli` was found: through the seat link the launch put first on its PATH, or as the first `rig` on its PATH (a
   *  managed launch's PATH has no seat link). Absent on a record with `rigCli` from before this was kept: a seat link. */
  rigVia?: LaunchRigVia;
  /** The `rig` the lookup found: for `rigVia: "path"`, the one the seat's shell looks up again each time it runs rig; for a
   *  seat link read live, the link itself (absent: the link in the folder named for `rigCli`). */
  rigPath?: string;
}

/** How a launched process's `rig` was found (seat-rig-cli.ts). */
export type LaunchRigVia = "seat-link" | "path";

export function parseClaudeLaunchRecord(json: string | null | undefined): ClaudeLaunchRecord | null {
  try {
    const value = JSON.parse(json ?? "null") as Partial<ClaudeLaunchRecord> | null;
    if (!value || typeof value.pid !== "number" || typeof value.startedAt !== "string" || !value.startedAt) return null;
    return {
      pid: value.pid, startedAt: value.startedAt,
      launcher: typeof value.launcher === "string" ? value.launcher : null,
      launcherHow: typeof value.launcherHow === "string" ? value.launcherHow : "",
      ...(value.launcherReconstructed === true ? { launcherReconstructed: true } : {}),
      ...(value.paneShell === "path" || value.paneShell === "alias" || value.paneShell === "function" ? { paneShell: value.paneShell } : {}),
      executable: typeof value.executable === "string" ? value.executable : null,
      version: typeof value.version === "string" ? value.version : null,
      ...(typeof value.versionNote === "string" ? { versionNote: value.versionNote } : {}),
      by: value.by === "restart_in_place" ? "restart_in_place" : "startup",
      recordedAt: typeof value.recordedAt === "string" ? value.recordedAt : "",
      ...(typeof value.rigCli === "string" && value.rigCli ? {
        rigCli: value.rigCli,
        ...(value.rigVia === "seat-link" || value.rigVia === "path" ? { rigVia: value.rigVia } : {}),
        ...(typeof value.rigPath === "string" && value.rigPath ? { rigPath: value.rigPath } : {}),
      } : {}),
    };
  } catch { return null; }
}

/** The file a launcher selects now (symlinks followed), when it is an executable file; null otherwise. */
export function launcherTarget(launcher: string): string | null {
  try {
    if (process.platform === "win32" && nodePath.extname(launcher).toLowerCase() === ".cmd") {
      return resolveWindowsCommand([launcher], "", undefined, undefined, { nodeExecutable: process.execPath })[1] ?? null;
    }
    fs.accessSync(launcher, fs.constants.X_OK);
    if (!fs.statSync(launcher).isFile()) return null;
    return fs.realpathSync(launcher);
  } catch { return null; }
}

/** The seat's recorded start path as its next launch reuses it (#4488): the record's launcher and the file it selects
 *  now (an update since is the Claude that starts), or null when the record names no launcher (a shell alias or function,
 *  or only a version file) or that launcher no longer resolves. The launch and every check of what it can run (a
 *  permission mode's capability, a switch preview) share this one selection. On Windows npm's launcher (`claude.cmd`)
 *  selects its package's JS entry, which runs under Node, so the selection is Node with that entry as its script. */
export function seatStartExecutable(record: ClaudeLaunchRecord | null | undefined, platform: NodeJS.Platform = process.platform,
  nodeExecutable: string = process.execPath): { executable: string; script?: string; launcher: string } | null {
  if (!record?.launcher || isVersionFile(record.launcher)) return null;
  if (platform === "win32" && nodePath.extname(record.launcher).toLowerCase() === ".cmd") {
    try {
      const [node, script] = resolveWindowsCommand([record.launcher], "", undefined, undefined, { nodeExecutable, packageName: "@anthropic-ai/claude-code" });
      return node && script && node !== record.launcher ? { executable: node, script, launcher: record.launcher } : null;
    } catch { return null; }
  }
  const executable = launcherTarget(record.launcher);
  return executable ? { executable, launcher: record.launcher } : null;
}

export const SCRIPT_RUNTIMES = /^(?:node|nodejs|bun)(?:\.exe)?$/i;

/** A native installer's version-specific file (`…/claude/versions/2.1.300`): what a launcher selects, never the
 *  installation's launcher. Relaunching it keeps that version after an update. */
export function isVersionFile(path: string): boolean {
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(nodePath.basename(path));
}

/** A regular file that is neither a symlink nor a `#!` script: Claude itself, not something that selects it. */
export function isPlainFile(path: string): boolean {
  try { return fs.lstatSync(path).isFile() && !fileStartsWithShebang(path); } catch { return false; }
}

/**
 * Whether a path a command line *names* is only the file the Claude process runs, not the installation's launcher:
 * decided by structure. A named path that is the process's own running file (the OS names it) and is itself neither a
 * symlink nor a script is the resolved file (a native version file, a Homebrew cask's
 * `Caskroom/claude-code/<version>/claude`, a managed or kept-pane launch's realpath). A launcher selects such a file: a
 * symlink (native, npm, Homebrew's bin link) or a wrapper script. The version-file name is a backstop for when the OS
 * doesn't name the running file. A `claude` found by a PATH lookup is never judged by this: that lookup is the
 * installation's own selection, and a plain file there is replaced in place by its updater (as npm's is).
 */
export function isRunningFileItself(path: string, executablePath: string | null, plainFile: (path: string) => boolean = isPlainFile): boolean {
  if (isVersionFile(path)) return true;
  return !!executablePath && samePath(path, executablePath) && plainFile(path);
}

export function samePath(a: string, b: string): boolean {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return a === b; }
}

/** Whether `file` is the one a process runs, unchanged since it started: the OS's file for it (or, under a script runtime,
 *  the script it runs), last changed before its start. ps start times have whole seconds, so a change in the start's
 *  second can't be ordered. Returns the reason when it can't be shown. */
export function runsUnchangedFile(file: string, process: { executablePath?: string | null; startedAt: string },
  stat: (path: string) => { ctimeMs: number } | null = (path) => { try { return fs.statSync(path); } catch { return null; } }): true | string {
  const exe = process.executablePath ?? null;
  if (!exe) return "the OS didn't name the file the process runs";
  const script = SCRIPT_RUNTIMES.test(nodePath.basename(exe));
  if (!script && !samePath(file, exe)) return `the process runs ${exe}, not ${file}, which its launcher selected by then`;
  const started = Date.parse(process.startedAt);
  const changed = stat(file)?.ctimeMs;
  if (changed === undefined || Number.isNaN(started)) return `${file}'s change time or the process's start time couldn't be read`;
  if (Math.floor(changed / 1000) >= Math.floor(started / 1000)) return `${file} changed after the process started (an update landing then)`;
  return true;
}

/** A file's identity, for telling whether it changed between two reads. */
export type FileStamp = { ctimeMs: number; ino?: number; size?: number };

/** The version a process's file had when the process started (the maintainer's round 2, item 2): the file's identity is
 *  taken once, checked against the process's start (runsUnchangedFile), and again after its --version read. The version
 *  counts only when the file is unchanged across the read; otherwise it's unknown, with the reason. Used by every launch's
 *  record (startup) and by the restart's record of its replacement. */
export async function versionOfRunningFile(file: string, process: { executablePath?: string | null; startedAt: string },
  readVersion: (file: string) => Promise<string | null>,
  stat: (path: string) => FileStamp | null = (path) => { try { return fs.statSync(path); } catch { return null; } }): Promise<{ version: string | null; note: string | null }> {
  const before = stat(file);
  const runs = runsUnchangedFile(file, process, () => before);
  if (runs !== true) return { version: null, note: runs };
  const read = await readVersion(file).catch(() => null);
  const after = stat(file);
  const same = !!before && !!after && before.ino === after.ino && before.size === after.size && before.ctimeMs === after.ctimeMs;
  if (!same) return { version: null, note: `${file} changed while its --version was read (an update landing then), so that version isn't credited` };
  // An unreadable version is null with no note here: each caller words that case for its own reader.
  return { version: read, note: null };
}

/**
 * The launcher a Claude process was started through, from its own command line and environment:
 * - a script its runtime runs (`node /opt/homebrew/bin/claude`, an npm install's bin link): that script;
 * - an absolute argv[0]: that path;
 * - a bare name (`claude`, as a pane's shell runs it): looked up on the process's own PATH, as its shell did, never the
 *   daemon's;
 * - otherwise no launcher: only the file it runs (a version-specific argv[0], or the OS's name for its executable).
 * `typed`: the bare name the launch itself looked up, which comes first: a classic launch types `claude` into its shell;
 * a managed launch (`lookedUpBy: "managed"`) finds `claude` on the PATH it gives Claude, then runs the file that resolves
 * to, so argv[0] names only that file.
 */
export function resolveClaudeLauncher(input: { argv: readonly string[]; env: Readonly<Record<string, string>> | null; cwd: string | null;
  executablePath: string | null; typed?: string | null; lookedUpBy?: "classic" | "managed" | "either" }): { launcher: string | null; file: string | null; how: string } {
  // A launch that looked up a bare name is looked up first, as it did: a wrapper found there that execs a pinned Claude
  // leaves that Claude's path as argv[0], and the wrapper is still the launcher.
  if (input.typed && !input.typed.includes("/")) {
    const found = onPath(input.typed, input.env, input.cwd);
    if (found) return { launcher: found, file: null, how: input.lookedUpBy === "managed"
      ? `the managed launch looked up \`${input.typed}\` on the PATH it gave Claude; looked up there again`
      : input.lookedUpBy === "either"
        ? `\`${input.typed}\` looked up on the running Claude's own PATH, as its launch did (a classic launch types it; a managed one looks it up there)`
        : `the launch typed \`${input.typed}\`, looked up on its own PATH` };
  }
  const [argv0, argv1] = input.argv;
  if (argv0 && SCRIPT_RUNTIMES.test(nodePath.basename(argv0)) && argv1 && nodePath.isAbsolute(argv1)) {
    return { launcher: argv1, file: null, how: `the script its runtime runs (${nodePath.basename(argv0)} ${argv1})` };
  }
  if (argv0 && nodePath.isAbsolute(argv0)) {
    return isRunningFileItself(argv0, input.executablePath)
      ? { launcher: null, file: argv0, how: `its command line names only the file it runs (${argv0}), not the installation's launcher` }
      : { launcher: argv0, file: null, how: "its command line names it" };
  }
  if (argv0 && !argv0.includes("/")) {
    const found = onPath(argv0, input.env, input.cwd);
    if (found) return { launcher: found, file: null, how: `\`${argv0}\` looked up on its own PATH` };
  }
  if (input.executablePath) {
    return { launcher: null, file: input.executablePath, how: "only the OS's name for its executable (the resolved file, not a launcher) was found" };
  }
  return { launcher: null, file: null, how: "neither its command line, its PATH nor the OS names it" };
}

/** The file a running Claude runs, from its executable and command line: the executable, or, when that is a script
 *  runtime (an npm install's Claude run by node), the absolute script it runs; null when that script isn't named. Never
 *  the runtime, whose version isn't Claude's. */
export function runningClaudeFile(executablePath: string | null, argv: readonly string[]): string | null {
  if (!executablePath || !SCRIPT_RUNTIMES.test(nodePath.basename(executablePath))) return executablePath;
  const script = argv[1];
  return script && nodePath.isAbsolute(script) ? script : null;
}

/** `name` looked up on a process's own PATH (relative entries against its folder), as its shell would. */
function onPath(name: string, env: Readonly<Record<string, string>> | null, cwd: string | null): string | null {
  if (process.platform === "win32" && env) {
    const search = readPlatformEnv(env, "PATH");
    return search === undefined ? null : findWindowsExecutable(name, search, readPlatformEnv(env, "PATHEXT"), cwd ?? undefined).selected ?? null;
  }
  if (env?.PATH === undefined) return null;
  for (const dir of env.PATH.split(nodePath.delimiter)) {
    const absolute = dir && nodePath.isAbsolute(dir) ? dir : dir && cwd ? nodePath.resolve(cwd, dir) : null;
    if (!absolute) continue;
    const candidate = nodePath.join(absolute, name);
    if (launcherTarget(candidate)) return candidate;
  }
  return null;
}

/** Whether a launcher's target is a script rather than Claude itself: a custom wrapper, whose own choice of Claude (and
 *  version) is kept. An npm install's entry script (`cli.js`) is Claude itself. */
export function isCustomLauncherScript(target: string): boolean {
  return !/^cli\.m?js$/.test(nodePath.basename(target)) && fileStartsWithShebang(target);
}
