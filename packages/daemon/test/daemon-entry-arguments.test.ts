import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import { findFreePort } from "./helpers/scenario-daemon.js";
import { resolveDaemonDbPath } from "../src/daemon-db-path.js";
import { DAEMON_ENTRY_HELP, daemonEntryArguments } from "../src/daemon-entry-arguments.js";

// The daemon entry takes no arguments. Before, `node dist/index.js --help` (or --version, or a --db meant for
// rig daemon start) was ignored without a word: a daemon started, opened and migrated the home's database and started
// its services. Now a help or version request is answered before the daemon starts or its database opens, and any
// other argument gets a warning that it was ignored, then the daemon starts from its environment as before.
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

/** The warning's stderr, or "" when the answer is no warning. */
const warning = (args: string[]): string => {
  const answer = daemonEntryArguments(args);
  return answer && !answer.exit ? answer.stderr : "";
};

describe("daemonEntryArguments", () => {
  const stamped = { semver: "0.7.27", commit: "0123456789abcdef", dirty: false, builtAt: "2026-12-01T00:00:00.000Z" };

  it("returns null with no arguments, so the daemon starts as before", () => {
    expect(daemonEntryArguments([])).toBeNull();
  });

  it.each([["--help"], ["-h"]])("answers %s with the usage, to exit", (flag) => {
    expect(daemonEntryArguments([flag])).toEqual({ exit: true, stdout: DAEMON_ENTRY_HELP });
  });

  it("answers help before anything else on the line", () => {
    expect(daemonEntryArguments(["--db", "/elsewhere.sqlite", "--help"])).toEqual({ exit: true, stdout: DAEMON_ENTRY_HELP });
    expect(daemonEntryArguments(["--version", "--help"])).toEqual({ exit: true, stdout: DAEMON_ENTRY_HELP });
  });

  it.each([["--version"], ["-V"]])("answers %s with the stamped version, to exit", (flag) => {
    expect(daemonEntryArguments([flag], stamped)).toEqual({ exit: true, stdout: "0.7.27 (01234567)\n" });
    expect(daemonEntryArguments([flag], { ...stamped, dirty: true })).toEqual({ exit: true, stdout: "0.7.27 (01234567, dirty)\n" });
    expect(daemonEntryArguments(["--port", "7500", flag], stamped)).toEqual({ exit: true, stdout: "0.7.27 (01234567)\n" });
  });

  it("says an unstamped development build is one, never an invented version", () => {
    expect(daemonEntryArguments(["--version"], { semver: null, commit: null, dirty: null, builtAt: null }))
      .toEqual({ exit: true, stdout: "unstamped development build\n" });
  });

  it.each([[["--db", "/elsewhere.sqlite"]], [["--port", "7500"]], [["start"]]])("warns that it ignored %j, and lets the daemon start", (args) => {
    expect(daemonEntryArguments(args)).toMatchObject({ exit: false });
    const stderr = warning(args);
    expect(stderr).toContain(`ignored ${args.map((arg) => JSON.stringify(arg)).join(" ")}.`);
    expect(stderr).toContain("configuration its environment gives it");
    expect(stderr).toContain("rig daemon start --help");
    // It mustn't read as if the argument took effect, or as if nothing started.
    expect(stderr).not.toMatch(/nothing (was )?started|not start|took effect|using (the )?(--db|--port|\/elsewhere)/i);
  });
});

describe("the daemon entry run with arguments", () => {
  let scaffold: HermeticScaffold | undefined;
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    children.length = 0;
    scaffold?.cleanup();
    scaffold = undefined;
  });

  interface Entry {
    child: ChildProcess;
    stdout: () => string;
    stderr: () => string;
    closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  }

  // As daemon-entry-own-record.test.ts runs the entry: loopback only, so a daemon that starts never binds another
  // interface of the host, and no kernel rig.
  const startEntry = (args: string[], port: number): Entry => {
    scaffold ??= prepareHermeticEnv();
    const env = { ...scaffold.env, OPENRIG_PORT: String(port), OPENRIG_BIND_HOST: "127.0.0.1", OPENRIG_NO_KERNEL: "1" };
    const child = spawn(process.execPath, [ENTRY, ...args], { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => { stdout += chunk; });
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    // "close", not "exit": the child's stdio can still be open at "exit", so output read then could be incomplete. A
    // spawn that fails rejects at once rather than waiting out a timeout.
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, fail) => {
      child.once("error", fail);
      child.once("close", (code, signal) => done({ code, signal }));
    });
    return { child, stdout: () => stdout, stderr: () => stderr, closed };
  };

  const runEntry = async (args: string[]): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> => {
    const entry = startEntry(args, await findFreePort());
    // A daemon that started would keep running: bound the wait, then end it, so the failure says what it printed.
    const timer = setTimeout(() => entry.child.kill("SIGKILL"), 15_000);
    try {
      const { code, signal } = await entry.closed;
      return { code, signal, stdout: entry.stdout(), stderr: entry.stderr() };
    } finally {
      clearTimeout(timer);
    }
  };

  const ready = async (entry: Entry, port: number): Promise<void> => {
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (entry.child.exitCode !== null) throw new Error(`the daemon exited ${entry.child.exitCode} before it answered:\n${entry.stdout()}${entry.stderr()}`);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2_000) });
        if (res.ok) return;
      } catch { /* not listening yet */ }
      if (Date.now() > deadline) throw new Error(`no /healthz answer in 90 s:\n${entry.stdout()}${entry.stderr()}`);
      await new Promise((r) => setTimeout(r, 250));
    }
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
    const expected = daemonEntryArguments([flag], entryBuild);
    expect(expected?.exit).toBe(true);
    expect(run.stdout).toBe(expected?.exit ? expected.stdout : "");
    expect(run.stderr).toBe("");
    expect(homes(), `${flag} wrote to OPENRIG_HOME, HOME or the state dir`).toEqual(before);
  }, 30_000);

  it("warns about a --db meant for rig daemon start, then starts the daemon on its environment's database, and stops", async () => {
    scaffold = prepareHermeticEnv();
    const elsewhere = join(scaffold.stateDir, "elsewhere.sqlite");
    const port = await findFreePort();
    const entry = startEntry(["--db", elsewhere], port);
    await ready(entry, port);
    // The daemon's own record names the database it opened: its environment's, not the argument's.
    const dbPath = resolveDaemonDbPath(scaffold.env.OPENRIG_DB, scaffold.openrigHome);
    expect(JSON.parse(readFileSync(join(scaffold.openrigHome, "daemon.json"), "utf8"))).toMatchObject({ pid: entry.child.pid, port, db: dbPath });
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(elsewhere), "the ignored --db path was created").toBe(false);
    entry.child.kill("SIGTERM");
    const { code } = await entry.closed;
    expect(code, `${entry.stdout()}${entry.stderr()}`).toBe(0);
    expect(entry.stderr()).toContain(`ignored "--db" ${JSON.stringify(elsewhere)}.`);
    expect(entry.stderr()).toContain("rig daemon start --help");
  }, 120_000);
});
