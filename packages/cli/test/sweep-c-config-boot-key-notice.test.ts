// SWEEP-c (shape f2576102) — persist-WITHOUT-reconcile honesty floor: setting a
// BOOT-ONLY key while the daemon runs prints the restart-required notice (silent
// stale -> loud honest). Live-reload (ii) routed as its own arch item, not built here.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { configCommand } from "../src/commands/config.js";

function runSet(key: string, value: string, daemonRunning: boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweepc-"));
  const cmd = configCommand(path.join(dir, "config.json"), {
    probeDaemonRunning: async () => daemonRunning,
  });
  return cmd.parseAsync(["node", "rig", "set", key, value]).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

describe("SWEEP-c — boot-only config keys warn while the daemon runs", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { errSpy = vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {}); });
  afterEach(() => vi.restoreAllMocks());

  it.each([["daemon.port", "9999"], ["daemon.db_conflict", "stop"]])("%s with a RUNNING daemon prints the restart-required notice", async (key, value) => {
    await runSet(key, value, true);
    const out = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(out).toMatch(/next daemon restart|restart the daemon/i);
  });

  it("tmux selection reports both restart and pending live-session migration", async () => {
    await runSet("terminal.tmux_server", "isolated", true);
    const out = errSpy.mock.calls.map(c => c.join(" ")).join("\n");
    expect(out).toMatch(/next daemon restart/);
    expect(out).toMatch(/surviving sessions keep their previous server/);
    expect(out).toContain("rig terminal status");
  });

  it.each([["daemon.seat_poll_interval_ms", "2000"], ["daemon.identity_poll_interval_ms", "15000"]])("%s with a RUNNING daemon says the daemon applies it, not that it needs a restart", async (key, value) => {
    vi.stubEnv("OPENRIG_SEAT_POLL_INTERVAL_MS", "");
    vi.stubEnv("OPENRIG_IDENTITY_POLL_INTERVAL_MS", "");
    await runSet(key, value, true);
    const out = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    vi.unstubAllEnvs();
    expect(out).toContain(`the running daemon applies '${key}' within about a second unless its own environment sets it; rig ps --resources shows the cadence it is using.`);
    expect(out).not.toMatch(/restart/i);
  });

  it("a poll key masked by this shell's environment says the daemon's own environment decides", async () => {
    vi.stubEnv("OPENRIG_SEAT_POLL_INTERVAL_MS", "1500");
    await runSet("daemon.seat_poll_interval_ms", "2000", true);
    const out = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    vi.unstubAllEnvs();
    expect(out).toContain("unless its own environment sets it, as this shell's does");
  });

  it("a non-boot key prints NO notice; boot key with daemon down prints NO notice", async () => {
    await runSet("workspace.root", "/tmp/x", true);
    await runSet("daemon.port", "9999", false);
    const out = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(out).not.toMatch(/restart/i);
  });
});
