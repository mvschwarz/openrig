// #3766 slice 03 — which Claude a seat's installation launches, and what it was at the launch.
//
// "Installed version" is the version this seat's installation and launcher select, not the newest release or whichever
// `claude` leads the daemon's own PATH. The launcher (a native installer's stable symlink, an npm bin link, a custom
// wrapper) is kept apart from the file it selects: npm replaces that file in place, and the native installer repoints
// its symlink at a new version directory while the old one still exists, so reopening the old file keeps the old version.
// A launch records its launcher, the file it selected and that file's version then; nothing later can recover the version
// of a file that has since been replaced.
import fs from "node:fs";
import nodePath from "node:path";
import { fileStartsWithShebang } from "./claude-managed-launch.js";

export interface ClaudeLaunchRecord {
  /** The launched Claude: the record applies to this process only. */
  pid: number;
  startedAt: string;
  /** The installation's launcher: the path the launch named, or the launch's `claude` looked up on its own PATH. */
  launcher: string | null;
  /** How the launcher was established, in words. */
  launcherHow: string;
  /** The file the launcher selected at the launch. */
  executable: string | null;
  /** `<executable> --version`, read at the launch; null when it couldn't be read. */
  version: string | null;
  /** Which path recorded it: a startup launch (classic, managed, restore, fork) or an in-place restart's relaunch. */
  by: "startup" | "restart_in_place";
  recordedAt: string;
}

export function parseClaudeLaunchRecord(json: string | null | undefined): ClaudeLaunchRecord | null {
  try {
    const value = JSON.parse(json ?? "null") as Partial<ClaudeLaunchRecord> | null;
    if (!value || typeof value.pid !== "number" || typeof value.startedAt !== "string" || !value.startedAt) return null;
    return {
      pid: value.pid, startedAt: value.startedAt,
      launcher: typeof value.launcher === "string" ? value.launcher : null,
      launcherHow: typeof value.launcherHow === "string" ? value.launcherHow : "",
      executable: typeof value.executable === "string" ? value.executable : null,
      version: typeof value.version === "string" ? value.version : null,
      by: value.by === "restart_in_place" ? "restart_in_place" : "startup",
      recordedAt: typeof value.recordedAt === "string" ? value.recordedAt : "",
    };
  } catch { return null; }
}

/** The file a launcher selects now (symlinks followed), when it is an executable file; null otherwise. */
export function launcherTarget(launcher: string): string | null {
  try {
    fs.accessSync(launcher, fs.constants.X_OK);
    if (!fs.statSync(launcher).isFile()) return null;
    return fs.realpathSync(launcher);
  } catch { return null; }
}

const SCRIPT_RUNTIMES = /^(?:node|nodejs|bun)$/;

/**
 * The launcher a Claude process was started through, from its own command line and environment:
 * - a script its runtime runs (`node /opt/homebrew/bin/claude`, an npm install's bin link): that script;
 * - an absolute argv[0]: that path;
 * - a bare name (`claude`, as a pane's shell runs it): looked up on the process's own PATH, as its shell did, never the
 *   daemon's;
 * - otherwise the OS's name for its executable, which is the resolved file, not a launcher.
 */
export function resolveClaudeLauncher(input: { argv: readonly string[]; env: Readonly<Record<string, string>> | null; cwd: string | null;
  executablePath: string | null }): { launcher: string | null; how: string } {
  const [argv0, argv1] = input.argv;
  if (argv0 && SCRIPT_RUNTIMES.test(nodePath.basename(argv0)) && argv1 && nodePath.isAbsolute(argv1)) {
    return { launcher: argv1, how: `the script its runtime runs (${nodePath.basename(argv0)} ${argv1})` };
  }
  if (argv0 && nodePath.isAbsolute(argv0)) return { launcher: argv0, how: "its command line names it" };
  if (argv0 && !argv0.includes("/") && input.env?.PATH !== undefined) {
    for (const dir of input.env.PATH.split(nodePath.delimiter)) {
      const absolute = dir && nodePath.isAbsolute(dir) ? dir : dir && input.cwd ? nodePath.resolve(input.cwd, dir) : null;
      if (!absolute) continue;
      const candidate = nodePath.join(absolute, argv0);
      if (launcherTarget(candidate)) return { launcher: candidate, how: `\`${argv0}\` looked up on its own PATH` };
    }
  }
  if (input.executablePath) {
    return { launcher: input.executablePath, how: "only the OS's name for its executable (the resolved file, not a launcher) was found" };
  }
  return { launcher: null, how: "neither its command line, its PATH nor the OS names it" };
}

/** Whether a launcher's target is a script rather than Claude itself: a custom wrapper, whose own choice of Claude (and
 *  version) is kept. An npm install's entry script (`cli.js`) is Claude itself. */
export function isCustomLauncherScript(target: string): boolean {
  return !/(?:^|\/)cli\.m?js$/.test(target) && fileStartsWithShebang(target);
}
