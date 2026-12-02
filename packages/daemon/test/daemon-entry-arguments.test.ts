import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import { findFreePort } from "./helpers/scenario-daemon.js";
import { DAEMON_ENTRY_HELP, DAEMON_ENTRY_USAGE_EXIT_CODE, daemonEntryArguments } from "../src/daemon-entry-arguments.js";

// The daemon entry takes no arguments. Before, `node dist/index.js --help` (or --version, or a --db meant for
// rig daemon start) was ignored: a daemon started, opened and migrated the home's database and started its services.
// Now a help or version request is answered, and any other argument refused, before the daemon starts or its database
// opens.
const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = resolve(HERE, "../dist/index.js");
const ENTRY_BUILD_INFO = resolve(HERE, "../dist/build-info.js");

/** Every path under root, relative, so a run that writes anything there shows up as a difference. */
function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      out.push(relative(root, path));
      if (entry.isDirectory()) walk(path);
    }
  };
  walk(root);
  return out.sort();
}

describe("daemonEntryArguments", () => {
  const stamped = { semver: "0.7.27", commit: "0123456789abcdef", dirty: false, builtAt: "2026-12-01T00:00:00.000Z" };

  it("returns null with no arguments, so the daemon starts as before", () => {
    expect(daemonEntryArguments([])).toBeNull();
  });

  it.each([["--help"], ["-h"]])("answers %s with the usage and exit 0", (flag) => {
    expect(daemonEntryArguments([flag])).toEqual({ exitCode: 0, stdout: DAEMON_ENTRY_HELP });
  });

  it("answers help before anything else on the line", () => {
    expect(daemonEntryArguments(["--db", "/elsewhere.sqlite", "--help"])).toEqual({ exitCode: 0, stdout: DAEMON_ENTRY_HELP });
  });

  it.each([["--version"], ["-V"]])("answers %s with the stamped version and exit 0", (flag) => {
    expect(daemonEntryArguments([flag], stamped)).toEqual({ exitCode: 0, stdout: "0.7.27 (01234567)\n" });
    expect(daemonEntryArguments([flag], { ...stamped, dirty: true })).toEqual({ exitCode: 0, stdout: "0.7.27 (01234567, dirty)\n" });
  });

  it("says an unstamped development build is one, never an invented version", () => {
    expect(daemonEntryArguments(["--version"], { semver: null, commit: null, dirty: null, builtAt: null }))
      .toEqual({ exitCode: 0, stdout: "unstamped development build\n" });
  });

  it.each([[["--db", "/elsewhere.sqlite"]], [["--port", "7500"]], [["start"]]])("refuses %j with EX_USAGE, naming the first argument", (args) => {
    const answer = daemonEntryArguments(args);
    expect(answer?.exitCode).toBe(DAEMON_ENTRY_USAGE_EXIT_CODE);
    expect(answer?.stdout).toBeUndefined();
    expect(answer?.stderr).toContain(`got ${JSON.stringify(args[0])}`);
    expect(answer?.stderr).toContain("rig daemon start");
  });
});

describe("the daemon entry run with arguments", () => {
  let scaffold: HermeticScaffold | undefined;

  afterEach(() => {
    scaffold?.cleanup();
    scaffold = undefined;
  });

  const runEntry = async (args: string[]): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> => {
    scaffold ??= prepareHermeticEnv();
    // A free loopback port: if the entry did start a daemon, it would bind here, never another interface of the host.
    const port = await findFreePort();
    const env = { ...scaffold.env, OPENRIG_PORT: String(port), OPENRIG_BIND_HOST: "127.0.0.1" };
    const child = spawn(process.execPath, [ENTRY, ...args], { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => { stdout += chunk; });
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    // A daemon that started would keep running: bound the wait, then end it, so the failure says what it printed.
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
      child.once("exit", (exitCode, exitSignal) => done({ code: exitCode, signal: exitSignal })));
    clearTimeout(timer);
    return { code, signal, stdout, stderr };
  };

  const homes = (): { openrig: string[]; home: string[]; state: string[] } =>
    ({ openrig: tree(scaffold!.openrigHome), home: tree(scaffold!.home), state: tree(scaffold!.stateDir) });

  it.each([["--help"], ["-h"], ["--version"], ["-V"]])("answers %s and exits 0, with nothing written to its homes", async (flag) => {
    scaffold = prepareHermeticEnv();
    const before = homes();
    const run = await runEntry([flag]);
    expect(run, `the entry didn't answer ${flag} and exit:\n${run.stdout}${run.stderr}`).toMatchObject({ code: 0, signal: null });
    // The version comes from the build the child runs: a packaged build stamps dist/build-info.js, the source stub doesn't.
    const { BUILD_INFO: entryBuild } = await import(pathToFileURL(ENTRY_BUILD_INFO).href);
    expect(run.stdout).toBe(flag === "--help" || flag === "-h" ? DAEMON_ENTRY_HELP : daemonEntryArguments([flag], entryBuild)!.stdout);
    expect(run.stderr).toBe("");
    expect(homes(), `${flag} wrote to OPENRIG_HOME, HOME or the state dir`).toEqual(before);
  }, 30_000);

  it("refuses an argument meant for rig daemon start with exit 64, before it opens any database", async () => {
    scaffold = prepareHermeticEnv();
    const before = homes();
    const run = await runEntry(["--db", join(scaffold.stateDir, "elsewhere.sqlite")]);
    expect(run, `the entry didn't refuse --db:\n${run.stdout}${run.stderr}`).toMatchObject({ code: DAEMON_ENTRY_USAGE_EXIT_CODE, signal: null });
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain('got "--db"');
    expect(homes(), "a refused start wrote to OPENRIG_HOME, HOME or the state dir").toEqual(before);
  }, 30_000);
});
