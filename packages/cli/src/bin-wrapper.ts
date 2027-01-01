#!/usr/bin/env node

import module from "node:module";
import os from "node:os";
import path from "node:path";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RunProgramIo } from "./cli-error.js";

const REEXEC_GUARD_ENV = "OPENRIG_BIN_REEXEC";

// Each `rig` is a new process: Node's on-disk compile cache lets the next call skip compiling the modules
// again. The cache dates from Node v22.1.0, but this JavaScript API from v22.8.0: before it, nothing is enabled.
// NODE_COMPILE_CACHE (Node enables it at startup, so this call finds it on) and NODE_DISABLE_COMPILE_CACHE still
// control it. A piped bare invocation only prints usage; cold-cache writes can otherwise delay its exit.
if (process.argv.length > 2 || (process.stdin.isTTY && process.stdout.isTTY)) enableCompileCache();

/** The cache lives in the OpenRig home's runtime folder, created owner-only, rather than Node's default under the shared
 *  temp folder. The home is resolved here, as `getOpenRigHome` does, because nothing may load before the cache is on. A
 *  home that doesn't exist yet gets no cache: creating it would change which home a later command picks. */
function enableCompileCache(): void {
  if (!module.enableCompileCache) return;
  // The shared home rule, carried here (below) because nothing may load before the cache is on.
  const home = openrigHomeOf();
  if (!existsSync(home)) return;
  const dir = path.join(home, "run", "compile-cache");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // The cache is optional: Node reports its own failure to use the folder and never throws.
  }
  module.enableCompileCache(dir);
}

// openrig-home rule (the one copy every file holds unchanged: openrig-core hooks/scripts/openrig-home.cjs; a test compares them)
function userHomeOf(env = process.env, platform = process.platform) {
  const home = typeof env.HOME === "string" && env.HOME.trim() !== "" ? env.HOME
    : platform === "win32" && typeof env.USERPROFILE === "string" && env.USERPROFILE.trim() !== "" ? env.USERPROFILE : "";
  if (home) return home;
  try { return os.userInfo().homedir || ""; } catch { return ""; }
}
function openrigHomeOf(env = process.env, platform = process.platform) {
  for (const key of ["OPENRIG_HOME", "RIGGED_HOME"]) {
    const value = env[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return path.join(userHomeOf(env, platform), ".openrig");
}
// end openrig-home rule

export function resolveBinEntry(invokedPath = process.argv[1], moduleUrl = import.meta.url): string {
  const wrapperPath = invokedPath ? realpathSync(invokedPath) : realpathSync(fileURLToPath(moduleUrl));
  const packageRoot = path.resolve(path.dirname(wrapperPath), "..");
  return path.join(packageRoot, "dist", "index.js");
}

export function isDirectRun(argv1 = process.argv[1], moduleUrl = import.meta.url): boolean {
  if (!argv1) return false;
  try {
    const canonical = process.platform === "win32" ? realpathSync.native : realpathSync;
    return canonical(argv1) === canonical(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

export function resolveNodeReexecBinary(
  currentExecPath = process.execPath,
  invokedPath = process.argv[1],
  env: NodeJS.ProcessEnv = process.env,
  exists: (candidate: string) => boolean = existsSync,
  realpath: (candidate: string) => string = realpathSync,
): string | null {
  if (!invokedPath) return null;
  if (env[REEXEC_GUARD_ENV] === "1") return null;

  try {
    const binDir = realpath(path.dirname(invokedPath));
    const siblingNode = path.join(binDir, process.platform === "win32" ? "node.exe" : "node");
    if (!exists(siblingNode)) return null;

    const normalizedSiblingNode = realpath(siblingNode);
    const normalizedCurrentExec = realpath(currentExecPath);
    if (normalizedSiblingNode === normalizedCurrentExec) return null;

    return normalizedSiblingNode;
  } catch {
    return null;
  }
}

function maybeReexecWithSiblingNode(argv = process.argv): void {
  const preferredNode = resolveNodeReexecBinary(process.execPath, argv[1], process.env);
  if (!preferredNode) return;

  const scriptPath = argv[1] ? realpathSync(argv[1]) : fileURLToPath(import.meta.url);
  // An alias is not runtime authority. Keep a working interpreter; only switch
  // when the installed native dependency actually loads under the alternative.
  if (canLoadInstalledNative(process.execPath, scriptPath)) return;
  if (!canLoadInstalledNative(preferredNode, scriptPath)) return;
  const result = spawnSync(preferredNode, [scriptPath, ...argv.slice(2)], {
    stdio: "inherit",
    env: {
      ...process.env,
      [REEXEC_GUARD_ENV]: "1",
    },
  });

  if (result.error) {
    throw result.error;
  }

  process.exit(result.status ?? 0);
}

export function canLoadInstalledNative(node: string, wrapper: string): boolean {
  const probe = spawnSync(node, ["--input-type=module", "-e",
    "import {createRequire} from 'node:module'; const require=createRequire(process.argv[1]); const D=require('better-sqlite3'); new D(':memory:').close();",
    wrapper,
  ], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
  return probe.status === 0;
}

/** A command whose modules cannot be loaded fails as any other command does: the shared error object on stdout under
 *  `--json`, `error: …` on stderr otherwise, and exit 1. A human run also gets the stack, which names the module and
 *  line that failed, as Node's own crash did. The error helpers are imported only here: statically, they and the
 *  client they import would load before the compile cache is on. Should they fail to load too, Node's crash stands. */
async function failedToLoad(argv: string[], error: unknown, io: RunProgramIo): Promise<void> {
  let helpers: typeof import("./cli-error.js");
  try {
    helpers = await import("./cli-error.js");
  } catch {
    throw error;
  }
  const { formatCliError, wantsJsonOutput } = helpers;
  const failure = formatCliError(error);
  const out = io.out ?? ((l: string) => process.stdout.write(l + "\n"));
  const err = io.err ?? ((l: string) => process.stderr.write(l + "\n"));
  if (wantsJsonOutput(argv.slice(2))) {
    out(JSON.stringify(failure));
  } else {
    err(`error: ${failure.error.message}`);
    if (error instanceof Error && error.stack) err(error.stack);
  }
  (io.exit ?? ((c: number) => process.exit(c)))(1);
}

export async function run(argv = process.argv, io: RunProgramIo = {}): Promise<void> {
  const normalizedArgv = [...argv];
  if (normalizedArgv[1]) {
    normalizedArgv[1] = realpathSync(normalizedArgv[1]);
  }

  const entryPath = resolveBinEntry(normalizedArgv[1], import.meta.url);
  const dist = path.dirname(entryPath);
  const first = normalizedArgv[2];
  const single = normalizedArgv.length === 3;
  const pipedBare = normalizedArgv.length === 2 && !(process.stdin.isTTY && process.stdout.isTTY);
  const rootHelp = pipedBare || (single && (first === "--help" || first === "-h" || first === "help"));
  const rootVersion = single && (first === "--version" || first === "-V");
  if (rootHelp || rootVersion) {
    try {
      process.exitCode = undefined;
      if (rootVersion) {
        const { CLI_VERSION } = await import(pathToFileURL(path.join(dist, "version.js")).href) as typeof import("./version.js");
        process.stdout.write(CLI_VERSION + "\n");
      } else {
        const { outputRootHelp } = await import(pathToFileURL(path.join(dist, "root-help.js")).href) as typeof import("./root-help.js");
        outputRootHelp(pipedBare);
      }
    } catch (error) {
      await failedToLoad(normalizedArgv, error, io);
    }
    return;
  }
  // A named command loads only its own module (lazy-program.ts), which ships beside the entry.
  if (normalizedArgv.length > 2) {
    const lazyPath = path.join(dist, "lazy-program.js");
    let lazy: typeof import("./lazy-program.js");
    let program: import("commander").Command | null;
    try {
      lazy = await import(pathToFileURL(lazyPath).href) as typeof lazy;
      // Only known command names can use the one-command tree for `help <command>`.
      const helpTarget = normalizedArgv[3];
      const command = first === "help" && normalizedArgv.length === 4 && helpTarget && lazy.COMMAND_LOADERS.has(helpTarget)
        ? helpTarget
        : first;
      program = await lazy.createLazyProgram(command);
    } catch (error) {
      await failedToLoad(normalizedArgv, error, io);
      return;
    }
    if (program) {
      await lazy.runProgram(program, normalizedArgv, io);
      return;
    }
  }

  const entryUrl = pathToFileURL(entryPath).href;
  let mod: {
    createProgram: () => import("commander").Command;
    runProgram: (program: import("commander").Command, argv: string[], io?: RunProgramIo) => Promise<number>;
    runFrontDoor?: (argv: readonly string[]) => Promise<boolean>;
  };
  try {
    mod = await import(entryUrl) as typeof mod;
  } catch (error) {
    await failedToLoad(normalizedArgv, error, io);
    return;
  }
  // Slice 17: the PUBLIC bin is the real front door — bare `rig` in a TTY
  // opens the TUI here, not only under a direct `node dist/index.js` run
  // (guard finding 1: importing the entry makes its isDirectRun false).
  // Feature-detected so the wrapper still runs an older sibling entry.
  const owned = mod.runFrontDoor ? await mod.runFrontDoor(normalizedArgv) : false;
  if (owned) return;
  // Slice 15: run through the shared error path so `--json` failures emit a JSON
  // error object with a nonzero exit instead of plain Commander text.
  await mod.runProgram(mod.createProgram(), normalizedArgv, io);
}

if (isDirectRun()) {
  maybeReexecWithSiblingNode(process.argv);
  await run(process.argv);
}
