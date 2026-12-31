// An upgrade's own `rig daemon start` can find this home's daemon still running the older version (an agent started it
// from the old install's advice while the upgrade ran). "Already running" then says which version runs and how to finish
// the upgrade, with the lines `rig daemon status` prints for it; never only that it runs. The same or a newer version, or a
// daemon that reports none, adds nothing. Nothing new is refused or required.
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

  it.each([
    ["the same version", stamped(CLI_SEMVER)],
    ["a newer version", stamped("999.0.0")],
    ["no version reported", null],
  ] as const)("%s: only that it runs, as before", async (_case, version) => {
    const message = await startError(deps(version));
    expect(message).toMatch(/Daemon already running \(pid 4242 on port 7433\)/);
    expect(message).not.toContain("Version:");
  });
});
