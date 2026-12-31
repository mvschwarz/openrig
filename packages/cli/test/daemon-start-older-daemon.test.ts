// An upgrade's own `rig daemon start` can find this home's daemon still running the older version (an agent started it
// from the old install's advice while the upgrade ran). "Already running" then says which version runs and how to finish
// the upgrade, with the lines `rig daemon status` prints for it; never only that it runs. The same or a newer version adds
// nothing; a version that can't be read (or isn't stamped) is said in one line, with no advice. Nothing new is refused or required.
import { describe, it, expect, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StartupRegistration } from "../src/daemon-startup.js";
import { daemonCommand } from "../src/commands/daemon.js";
import { CLI_VERSION } from "../src/version.js";

vi.mock("../src/build-info.js", async () => {
  const { readFileSync } = await import("node:fs");
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return { BUILD_INFO: { semver: version, commit: "1a2b3c4d5e6f7a8b9c0d", dirty: false, builtAt: "2026-12-29T00:00:00Z" } };
});

const CLI_SEMVER = CLI_VERSION.split(" ")[0]!;
const STATE: DaemonState = { pid: 4242, port: 7433, host: "127.0.0.1", db: "x.db", startedAt: "2026-12-29T00:00:00Z" };
const none: StartupRegistration = { manager: "systemd", registered: false, name: "openrig-daemon-abc.service", startsAtLogin: "no" };
const stamped = (semver: string) => ({ semver, commit: "0f0e0d0c0b0a09080706", dirty: false, builtAt: "2026-12-01T00:00:00Z" });

function deps(version: object | null): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as unknown as ChildProcess),
    fetch: vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok", pid: STATE.pid, ...(version ?? {}) }) })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(STATE) : null)),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    sleep: async () => {},
    startupRegistration: async () => none,
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
  } as LifecycleDeps;
}

async function startError(d: LifecycleDeps): Promise<string> {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const exitBefore = process.exitCode;
  try {
    let thrown = "";
    try { await daemonCommand(d).parseAsync(["start", "--no-kernel"], { from: "user" }); }
    catch (error) { thrown = error instanceof Error ? error.message : String(error); }
    // What the person sees: the command's own error output, or what it threw.
    return [thrown, ...err.mock.calls.map((call) => call.map(String).join(" "))].filter(Boolean).join("\n");
  } finally { err.mockRestore(); log.mockRestore(); process.exitCode = exitBefore; }
}

describe("rig daemon start finds this home's daemon already running", () => {
  it("an older daemon: it says which version runs and how to finish the upgrade", async () => {
    const message = await startError(deps(stamped("0.0.1")));
    expect(message).toMatch(/Daemon already running \(pid 4242 on port 7433\)/);
    expect(message).toContain(`  Version: the daemon runs 0.0.1 (0f0e0d0c), but the installed version is ${CLI_VERSION}: the daemon hasn't been restarted since the upgrade.`);
    expect(message).toContain("  Finish the upgrade with: `rig daemon restart`; the seats keep running.");
  });

  // Its process can't be seen from this shell, and its address answers: the start's advice says what rig daemon status says, that
  // a restart may refuse here and what to do then.
  it("an older daemon whose process this shell can't see: the advice keeps the may-refuse words status gives", async () => {
    const message = await startError({ ...deps(stamped("0.0.1")), processLiveness: () => "unknown" } as LifecycleDeps);
    expect(message).toMatch(/Daemon already running/);
    expect(message).toContain("  Finish the upgrade with: `rig daemon restart`; the seats keep running. It may refuse here: this shell can't see the daemon's process, so it stops it only through a service manager that runs it. If it refuses (nothing is stopped), run it from a shell that can see that process.");
  });

  // The start error describes the recorded daemon that blocked it, at its own address, never another daemon an OPENRIG_URL
  // in this shell names: here this home's daemon runs this install's version and the one at OPENRIG_URL is older.
  it("the recorded daemon, not the one OPENRIG_URL names: no upgrade advice when the recorded one is current", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:9999");
    try {
      const d = deps(stamped(CLI_SEMVER));
      d.fetch = vi.fn(async (url: string) => ({ ok: true, json: async () => ({ status: "ok", pid: STATE.pid,
        ...(String(url).includes(":9999") ? stamped("0.0.1") : stamped(CLI_SEMVER)) }) })) as LifecycleDeps["fetch"];
      const message = await startError(d);
      expect(message).toMatch(/Daemon already running \(pid 4242 on port 7433\)/);
      expect(message).not.toContain("Version:");
      expect(message).not.toContain("0.0.1");
      const asked = (d.fetch as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
      expect(asked.some((u) => u.includes(":7433/healthz"))).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });

  // An OPENRIG_URL here that names another responding daemon: the recorded one's older version is still said, but not the
  // restart that would finish the upgrade, since rig daemon restart refuses that mismatch before stopping either daemon.
  it("an older recorded daemon while OPENRIG_URL names another one: its version, and no restart advice that would be refused", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:9999");
    try {
      const d = deps(stamped("0.0.1"));
      d.fetch = vi.fn(async (url: string) => ({ ok: true, json: async () => ({ status: "ok", pid: STATE.pid,
        ...(String(url).includes(":9999") ? stamped(CLI_SEMVER) : stamped("0.0.1")) }) })) as LifecycleDeps["fetch"];
      const message = await startError(d);
      expect(message).toContain("the daemon runs 0.0.1 (0f0e0d0c)");
      expect(message).not.toContain("Finish the upgrade with: `rig daemon restart`");
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    ["the same version", stamped(CLI_SEMVER)],
    ["a newer version", stamped("999.0.0")],
  ] as const)("%s: only that it runs, as before", async (_case, version) => {
    const message = await startError(deps(version));
    expect(message).toMatch(/Daemon already running \(pid 4242 on port 7433\)/);
    expect(message).not.toContain("Version:");
  });

  // The recorded daemon's version can't be read: the start says so in one line and adds no upgrade advice, and the
  // already-running result stands. A health answer with no version stamp is said as that, not as an unreachable daemon.
  it("its version can't be read from its /healthz: one line saying so, and no upgrade advice", async () => {
    const d = deps(stamped("0.0.1"));
    // The running check needs only the answer; the version read needs its body, which here can't be parsed.
    d.fetch = vi.fn(async () => ({ ok: true, json: async () => { throw new SyntaxError("Unexpected end of JSON input"); } })) as LifecycleDeps["fetch"];
    const message = await startError(d);
    expect(message).toMatch(/Daemon already running \(pid 4242 on port 7433\)/);
    expect(message).toContain("  Version: the recorded daemon's version couldn't be read from its /healthz; no upgrade advice was added.");
    expect(message).not.toContain("Finish the upgrade");
  });

  it("its /healthz answers with no version stamp: the stamp is said to be unavailable, and no upgrade advice", async () => {
    const message = await startError(deps(null));
    expect(message).toMatch(/Daemon already running \(pid 4242 on port 7433\)/);
    expect(message).toContain("  Version: the recorded daemon's /healthz carried no version stamp; no upgrade advice was added.");
    expect(message).not.toContain("Finish the upgrade");
  });
});
