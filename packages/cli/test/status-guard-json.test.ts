import { CLI_VERSION } from "../src/version.js";
// A command's daemon precheck honours --json even when the command's own helper doesn't pass it on: many commands
// reach the shared guard through a getClient() that never sees their options, and printed plain text under --json.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { daemonStatusGuard } from "../src/daemon-lifecycle.js";
import type { DaemonStatus } from "../src/daemon-lifecycle.js";

describe("daemonStatusGuard under --json", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  const argv = process.argv;
  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.exitCode = undefined;
  });
  afterEach(() => { logSpy.mockRestore(); errSpy.mockRestore(); process.argv = argv; process.exitCode = undefined; });

  it("prints the JSON envelope on stdout when the command line asks for --json and the caller passes nothing", () => {
    process.argv = ["node", "rig", "queue", "list", "--json"];
    expect(daemonStatusGuard({ state: "stopped" } as DaemonStatus)).toBe(false);
    expect(errSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(logSpy.mock.calls[0]![0]));
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("daemon_not_running");
    expect(body.error.outcome).toBe("not_delivered");
    expect(process.exitCode).toBe(1);
  });

  it("keeps the three-line text without --json", () => {
    process.argv = ["node", "rig", "queue", "list"];
    expect(daemonStatusGuard({ state: "stopped" } as DaemonStatus)).toBe(false);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errSpy.mock.calls.map((c) => String(c[0]))).toEqual([
      "Error: Daemon not running.", "  This command needs a running daemon.", `  Run 'rig up' (it auto-starts the daemon), or 'rig daemon start': either starts this install's daemon, ${CLI_VERSION}. If OpenRig is being upgraded right now, let the upgrade start its daemon instead.`,
    ]);
  });

  it("lets a caller's explicit json: false win over the command line", () => {
    process.argv = ["node", "rig", "queue", "list", "--json"];
    expect(daemonStatusGuard({ state: "stopped" } as DaemonStatus, { json: false })).toBe(false);
    expect(logSpy).not.toHaveBeenCalled();
  });
});
