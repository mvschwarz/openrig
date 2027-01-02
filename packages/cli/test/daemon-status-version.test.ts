// `rig daemon status` says which OpenRig the running daemon is, beside the installed one (what `rig --version` prints).
// The daemon's version is the build stamp its /healthz already reports, so this makes no second request. When the two
// differ it says how to finish the upgrade; a daemon that reports no version reads unknown, never a guess.
import { describe, it, expect, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import { STATE_FILE, getDaemonStatus, restartDaemon, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StartupRegistration } from "../src/daemon-startup.js";
import { daemonCommand } from "../src/commands/daemon.js";
import { CLI_VERSION } from "../src/version.js";

// Loaded in the cells that use it, so each of the others fails on its own assertion before the module exists.
const versions = () => import("../src/daemon-running-version.js");

// A packaged CLI is stamped, as is the daemon it runs; the source tree's stub isn't.
vi.mock("../src/build-info.js", async () => {
  const { readFileSync } = await import("node:fs");
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return { BUILD_INFO: { semver: version, commit: "1a2b3c4d5e6f7a8b9c0d", dirty: false, builtAt: "2026-12-29T00:00:00Z" } };
});

const CLI_SEMVER = CLI_VERSION.split(" ")[0]!;
const STATE: DaemonState = { pid: 4242, port: 7433, host: "127.0.0.1", db: "x.db", startedAt: "2026-12-29T00:00:00Z" };
const OLDER = "0.0.1";
const NEWER = "999.0.0";

function deps(fetch: LifecycleDeps["fetch"], over: Partial<LifecycleDeps> = {}): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as unknown as ChildProcess),
    fetch: vi.fn(fetch),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(STATE) : null)),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    sleep: async () => {},
    ...over,
  };
}

/** A daemon whose /healthz answers with this body (beside its pid). */
const answers = (body: object): LifecycleDeps["fetch"] => async () => ({ ok: true, json: async () => ({ status: "ok", pid: STATE.pid, ...body }) });
/** The four stamp fields a packaged daemon's /healthz carries. */
const stamped = (semver: string, commit = "0f0e0d0c0b0a09080706") => ({ semver, commit, dirty: false, builtAt: "2026-12-01T00:00:00Z" });
const refused = async (): Promise<never> => { throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7433"), { code: "ECONNREFUSED" }); };

async function statusLines(d: LifecycleDeps): Promise<string[]> {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const exitBefore = process.exitCode;
  try {
    await daemonCommand(d).parseAsync(["status"], { from: "user" });
    // No new refusal and no exit-code change, whatever the versions.
    expect(process.exitCode).toBe(exitBefore);
    return log.mock.calls.map((call) => String(call[0]));
  } finally { log.mockRestore(); }
}

const registration = (verdict: "yes" | "no"): StartupRegistration => ({
  manager: "systemd", registered: true, name: "openrig-daemon-abc.service", startsAtLogin: "yes",
  matches: { verdict, differences: verdict === "no" ? ["daemon entry: it runs /old/daemon/dist/index.js; this install's is /new/daemon/dist/index.js"] : [] },
});
/** Nothing registered to start this home's daemon at login. */
const none: StartupRegistration = { manager: "systemd", registered: false, name: "openrig-daemon-abc.service", startsAtLogin: "no" };
/** A registration whose match with this install couldn't be read. */
const unknownMatch: StartupRegistration = { ...registration("yes"), matches: { verdict: "unknown", differences: [], reason: "its file couldn't be read" } };

describe("rig daemon status — the running daemon's version beside the installed one", () => {
  it("the installed version is what rig --version prints, stamped here", () => {
    expect(CLI_VERSION).toMatch(/^\d+\.\d+\.\d+\S* \(1a2b3c4d\)$/);
  });

  it("the same version: one plain line, from the one /healthz read", async () => {
    const d = deps(answers(stamped(CLI_SEMVER, "1a2b3c4d5e6f7a8b9c0d")));
    const lines = await statusLines(d);
    expect(lines[0]).toBe("Daemon running on port 7433 (pid 4242)");
    expect(lines[1]).toBe(`  Version: ${CLI_VERSION}, the same as the installed version`);
    expect(lines.join("\n")).not.toContain("Finish the upgrade");
    expect(d.fetch).toHaveBeenCalledTimes(1);
    expect(d.fetch).toHaveBeenCalledWith("http://127.0.0.1:7433/healthz");
  });

  it("an older daemon: it hasn't been restarted since the upgrade, and rig daemon restart finishes it", async () => {
    const lines = await statusLines(deps(answers(stamped(OLDER)), { startupRegistration: async () => none }));
    expect(lines[1]).toBe(`  Version: the daemon runs ${OLDER} (0f0e0d0c), but the installed version is ${CLI_VERSION}: the daemon hasn't been restarted since the upgrade.`);
    expect(lines[2]).toBe("  Finish the upgrade with: `rig daemon restart`; the seats keep running.");
  });

  // Status reads the daemon as running in two cases where rig daemon restart may refuse to stop it, sending no signal: this
  // shell can't see its recorded process, or this home has no record of it (only its address answered). The advice stays, and
  // says it may refuse there and what to do then.
  it("an older daemon a restart may refuse to stop: the advice says so, and what to do if it refuses", async () => {
    const unseen = await statusLines(deps(answers(stamped(OLDER)), { startupRegistration: async () => none, processLiveness: () => "unknown" }));
    expect(unseen[2]).toBe("  Finish the upgrade with: `rig daemon restart`; the seats keep running. It may refuse here: this shell can't see the daemon's process, so it stops it only through a service manager that runs it. If it refuses (nothing is stopped), run it from a shell that can see that process.");
    const unrecorded = await statusLines(deps(answers(stamped(OLDER)), { startupRegistration: async () => none,
      readFile: vi.fn(() => null), exists: vi.fn(() => false) }));
    // This daemon's /healthz names no host id, so whose it is couldn't be told: said before the version lines.
    expect(unrecorded[1]).toMatch(/^  Warning: This OpenRig home has no daemon record, and OpenRig couldn't tell whether the daemon at 127\.0\.0\.1:7433 is this home's/);
    expect(unrecorded[3]).toBe("  Finish the upgrade with: `rig daemon restart`; the seats keep running. It may refuse here: this home has no record of the running daemon (only its address answered), so it stops it only once it's shown to be this home's. If it refuses (nothing is stopped), stop the daemon where it was started, then run `rig daemon start`.");
  });

  // A restart through the OS manager starts what its unit or agent records. When whether that's this install couldn't be
  // read, the line names the restart without promising it finishes the upgrade, and what to run if it doesn't.
  it("an older daemon where a restart may not start the installed one: the restart, and what to run if the older one comes back", async () => {
    const then = `if the daemon still runs ${OLDER} (0f0e0d0c) after the restart, run \`rig daemon startup on\`, which updates it to this install and restarts the daemon through it.`;
    const reads: Array<[LifecycleDeps["startupRegistration"], string]> = [
      [async () => unknownMatch, "this home's systemd user unit"],
      [async () => { throw new Error("config unreadable"); }, "this home's login registration"],
      [undefined, "this home's login registration"],
    ];
    for (const [startupRegistration, named] of reads) {
      const lines = await statusLines(deps(answers(stamped(OLDER)), { startupRegistration }));
      expect(lines[1]).toBe(`  Version: the daemon runs ${OLDER} (0f0e0d0c), but the installed version is ${CLI_VERSION}: the daemon hasn't been restarted since the upgrade.`);
      expect(lines[2]).toBe(`  Restart it with: \`rig daemon restart\`; the seats keep running. Whether ${named} starts this install couldn't be read: ${then}`);
      expect(lines.join("\n")).not.toContain("Finish the upgrade");
    }
  });

  it("a daemon the OS manager runs from this install: rig daemon restart, which goes through it", async () => {
    const lines = await statusLines(deps(answers(stamped(OLDER)), { startupRegistration: async () => registration("yes") }));
    expect(lines[2]).toBe("  Finish the upgrade with: `rig daemon restart`; the seats keep running.");
    expect(lines.at(-1)).toMatch(/^Starts at login: yes \(systemd user unit openrig-daemon-abc\.service\); matches this install: yes$/);
  });

  it("a registration that doesn't match this install: rig daemon startup on, which updates it and restarts through it", async () => {
    const lines = await statusLines(deps(answers(stamped(OLDER)), { startupRegistration: async () => registration("no") }));
    expect(lines[2]).toBe("  Finish the upgrade with: `rig daemon startup on`, which updates the systemd user unit to this install and restarts the daemon through it; the seats keep running.");
    // The startup lines still come last, with their own differences.
    expect(lines.findIndex((line) => line.startsWith("Starts at login: yes"))).toBeGreaterThan(2);
    expect(lines).toContain("  Update it to this install with: rig daemon startup on");
  });

  it("a newer daemon than the installed one: says so, and that a restart would start the older one, with no finish line", async () => {
    for (const read of [none, registration("yes")]) {
      const lines = await statusLines(deps(answers(stamped(NEWER)), { startupRegistration: async () => read }));
      expect(lines[1]).toBe(`  Version: the daemon runs ${NEWER} (0f0e0d0c), newer than the installed version, ${CLI_VERSION}: a restart would start the older one.`);
      expect(lines.join("\n")).not.toContain("Finish the upgrade");
    }
  });

  // rig daemon restart goes through the OS manager when it runs the daemon, and the manager starts what its unit or agent
  // records: with a registration for another install, or one whose match or whole read is unknown, what a restart starts isn't
  // known, so the line stops at the two versions.
  it("a newer daemon where a restart may not start the installed one: the two versions, no claim about the restart", async () => {
    const reads: Array<LifecycleDeps["startupRegistration"]> = [async () => registration("no"), async () => unknownMatch,
      async () => { throw new Error("config unreadable"); }, undefined];
    for (const startupRegistration of reads) {
      const lines = await statusLines(deps(answers(stamped(NEWER)), { startupRegistration }));
      expect(lines[1]).toBe(`  Version: the daemon runs ${NEWER} (0f0e0d0c), newer than the installed version, ${CLI_VERSION}.`);
      expect(lines.join("\n")).not.toMatch(/a restart would|Finish the upgrade/);
    }
  });

  it("the same version from another build: both, with no claim about which is newer", async () => {
    const lines = await statusLines(deps(answers(stamped(CLI_SEMVER, "99aa88bb77cc66dd55ee"))));
    expect(lines[1]).toBe(`  Version: the daemon runs ${CLI_SEMVER} (99aa88bb); the installed version is ${CLI_VERSION}`);
    expect(lines.join("\n")).not.toContain("Finish the upgrade");
  });

  it("a daemon on another machine (OPENRIG_URL): both versions, no upgrade claim or restart advice", async () => {
    vi.stubEnv("OPENRIG_URL", "http://198.51.100.9:7433");
    try {
      const d = deps(answers(stamped(OLDER)));
      const lines = await statusLines(d);
      expect(d.fetch).toHaveBeenCalledWith("http://198.51.100.9:7433/healthz");
      expect(lines).toContain(`  Version: the daemon runs ${OLDER} (0f0e0d0c); the installed version is ${CLI_VERSION}`);
      expect(lines.join("\n")).not.toMatch(/Finish the upgrade|hasn't been restarted/);
    } finally { vi.unstubAllEnvs(); }
  });

  // rig daemon restart refuses an OPENRIG_URL that addresses another daemon than this home's record, so a daemon on this
  // machine at that address gets no restart advice either; one at the record's own address still does.
  it("an older daemon at an OPENRIG_URL on this machine that isn't this home's record: both versions, no restart advice", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:7555");
    try {
      const d = deps(answers(stamped(OLDER)), { startupRegistration: async () => none });
      const lines = await statusLines(d);
      expect(d.fetch).toHaveBeenCalledWith("http://127.0.0.1:7555/healthz");
      expect(lines).toContain(`  Version: the daemon runs ${OLDER} (0f0e0d0c); the installed version is ${CLI_VERSION}`);
      expect(lines.join("\n")).not.toMatch(/Finish the upgrade|Restart it with|hasn't been restarted/);
      await expect(restartDaemon({} as Parameters<typeof restartDaemon>[0], d)).rejects.toThrow(/^Not restarted: addressed http:\/\/127\.0\.0\.1:7555\/healthz/);
    } finally { vi.unstubAllEnvs(); }
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:7433");
    try {
      const lines = await statusLines(deps(answers(stamped(OLDER)), { startupRegistration: async () => none }));
      expect(lines).toContain("  Finish the upgrade with: `rig daemon restart`; the seats keep running.");
    } finally { vi.unstubAllEnvs(); }
  });

  it("an older daemon that reports no version: unknown, never a guess, from the same one read", async () => {
    const d = deps(answers({}));
    const lines = await statusLines(d);
    expect(lines[1]).toBe(`  Version: unknown (the daemon didn't report it); the installed version is ${CLI_VERSION}`);
    expect(lines.join("\n")).not.toContain("Finish the upgrade");
    expect(d.fetch).toHaveBeenCalledTimes(1);
  });

  it("a version field that isn't a version reads unknown", async () => {
    for (const semver of ["\u001b[31m0.8.8", "unknown", "", 88]) {
      const lines = await statusLines(deps(answers({ semver, commit: "0f0e0d0c" })));
      expect(lines[1]).toBe(`  Version: unknown (the daemon didn't report it); the installed version is ${CLI_VERSION}`);
    }
  });

  it("a version that isn't semver reads unknown, with no advice", async () => {
    for (const semver of ["8", "0.0.1-..", "0.0.1-rc..1", "0.0.1+", "0.0.1-rc_1", `0.0.1-${"a".repeat(60)}`]) {
      const lines = await statusLines(deps(answers({ semver, commit: "0f0e0d0c" }), { startupRegistration: async () => none }));
      expect(lines[1]).toBe(`  Version: unknown (the daemon didn't report it); the installed version is ${CLI_VERSION}`);
      expect(lines.join("\n")).not.toContain("Finish the upgrade");
    }
  });

  it("a daemon whose /healthz didn't answer: unknown, beside the UNHEALTHY line, and the command doesn't fail", async () => {
    const lines = await statusLines(deps(async () => { throw new Error("healthz probe timed out"); }));
    expect(lines[0]).toMatch(/^Daemon running on port 7433 \(pid 4242\) — process present but UNHEALTHY/);
    expect(lines).toContain(`  Version: unknown (the daemon didn't report it); the installed version is ${CLI_VERSION}`);
  });

  it("the daemon down: the installed version only, before the startup lines", async () => {
    const stopped = await statusLines(deps(refused, { exists: vi.fn(() => false), readFile: vi.fn(() => null), isProcessAlive: vi.fn(() => false),
      startupRegistration: async () => registration("yes") }));
    expect(stopped[0]).toBe("Daemon stopped");
    expect(stopped[1]).toBe(`  Installed version: ${CLI_VERSION}`);
    expect(stopped.at(-1)).toMatch(/^Starts at login: yes/);
    const stale = await statusLines(deps(refused, { isProcessAlive: vi.fn(() => false) }));
    expect(stale).toEqual(["Daemon PID is absent (stale state)", `  Installed version: ${CLI_VERSION}`]);
  });
});

describe("getDaemonStatus — the daemon's build from /healthz", () => {
  it("keeps a stamped daemon's semver, commit and dirty marker", async () => {
    const status = await getDaemonStatus(deps(answers(stamped(OLDER))));
    expect(status.version).toEqual({ semver: OLDER, commit: "0f0e0d0c0b0a09080706", dirty: false });
  });

  it("is absent for a daemon that reports no stamp, or one that didn't answer", async () => {
    expect((await getDaemonStatus(deps(answers({})))).version).toBeUndefined();
    expect((await getDaemonStatus(deps(async () => { throw new Error("healthz probe timed out"); }))).version).toBeUndefined();
  });
});

describe("runningVersion and compareSemver", () => {
  const installed = { semver: "0.8.8", commit: "1a2b3c4d5e6f", dirty: false };

  it("compares a stamped build by version and commit, a shorter commit matching a longer one it begins", async () => {
    const { runningVersion } = await versions();
    expect(runningVersion({ semver: "0.8.8", commit: "1a2b3c4d" }, installed)).toEqual({ installed: "0.8.8 (1a2b3c4d)", daemon: "0.8.8 (1a2b3c4d)", same: true });
    expect(runningVersion({ semver: "0.8.8", commit: "99aa88bb" }, installed)).toEqual({ installed: "0.8.8 (1a2b3c4d)", daemon: "0.8.8 (99aa88bb)", same: false });
    expect(runningVersion({ semver: "0.8.7", commit: "1a2b3c4d" }, installed)).toMatchObject({ same: false });
    expect(runningVersion({ semver: "0.8.8", commit: "1a2b3c4d", dirty: true }, installed)).toMatchObject({ daemon: "0.8.8 (1a2b3c4d, dirty)" });
  });

  it("is unknown when the daemon reports nothing, or only one side is stamped", async () => {
    const { runningVersion } = await versions();
    expect(runningVersion(undefined, installed)).toEqual({ installed: "0.8.8 (1a2b3c4d)", daemon: null, same: null });
    expect(runningVersion({ semver: "0.8.8", commit: "1a2b3c4d" }, { semver: "0.8.8", commit: null, dirty: null })).toEqual({ installed: "0.8.8", daemon: "0.8.8 (1a2b3c4d)", same: null });
  });

  it("orders versions as semver does, pre-releases below their release, and gives null for what isn't one", async () => {
    const { compareSemver } = await versions();
    expect(compareSemver("0.8.8", "0.8.7")).toBeGreaterThan(0);
    expect(compareSemver("0.8.10", "0.8.9")).toBeGreaterThan(0);
    expect(compareSemver("0.9.0", "0.10.0")).toBeLessThan(0);
    expect(compareSemver("0.8.8", "0.8.8-rc.2")).toBeGreaterThan(0);
    expect(compareSemver("0.8.8-rc.2", "0.8.8-rc.10")).toBeLessThan(0);
    expect(compareSemver("0.8.8-rc.1", "0.8.8-rc")).toBeGreaterThan(0);
    expect(compareSemver("0.8.8-1", "0.8.8-rc")).toBeLessThan(0);
    // Past Number's safe range, still exact.
    expect(compareSemver("0.8.8-9007199254740992", "0.8.8-9007199254740993")).toBeLessThan(0);
    expect(compareSemver("9007199254740993.0.0", "9007199254740992.0.0")).toBeGreaterThan(0);
    expect(compareSemver("0.8.8", "0.8.8")).toBe(0);
    expect(compareSemver("0.8.8+build.1", "0.8.8")).toBe(0);
    expect(compareSemver("0.8", "0.8.8")).toBeNull();
    // An empty pre-release or build identifier isn't semver.
    expect(compareSemver("0.8.8-..", "0.8.8")).toBeNull();
    expect(compareSemver("0.8.8-rc..1", "0.8.8-rc.1")).toBeNull();
    expect(compareSemver("0.8.8+", "0.8.8")).toBeNull();
  });
});
