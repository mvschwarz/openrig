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

  it.each([["daemon.port", "9999"], ["daemon.db_conflict", "stop"],
    ["daemon.slow_operations_max_bytes", "8388608"], ["daemon.slow_operations_backups", "6"]])("%s with a RUNNING daemon prints the restart-required notice", async (key, value) => {
    vi.stubEnv("OPENRIG_URL", "");
    vi.stubEnv("RIGGED_URL", "");
    await runSet(key, value, true);
    vi.unstubAllEnvs();
    const out = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(out).toMatch(/next daemon restart|restart the daemon/i);
    // One restart verb on every platform: it goes through the OS manager when one runs the daemon.
    expect(out).toContain("(`rig daemon restart`)");
    // The keys rig daemon startup on records in the unit or agent need it again; the others don't.
    if (key === "daemon.port") expect(out).toContain("If OpenRig starts at login (rig daemon startup on), run rig daemon startup on instead: its unit or agent records 'daemon.port'");
    else expect(out).not.toContain("rig daemon startup on");
  });

  it("tmux selection reports both restart and pending live-session migration", async () => {
    vi.stubEnv("OPENRIG_URL", "");
    vi.stubEnv("RIGGED_URL", "");
    await runSet("terminal.tmux_server", "isolated", true);
    vi.unstubAllEnvs();
    const out = errSpy.mock.calls.map(c => c.join(" ")).join("\n");
    expect(out).toMatch(/next daemon restart/);
    expect(out).toMatch(/surviving sessions keep their previous server/);
    expect(out).toContain("rig terminal status");
  });

  it.each([["daemon.seat_poll_interval_ms", "2000"], ["daemon.identity_poll_interval_ms", "15000"]])("%s with a RUNNING daemon says the daemon applies it, not that it needs a restart", async (key, value) => {
    vi.stubEnv("OPENRIG_SEAT_POLL_INTERVAL_MS", "");
    vi.stubEnv("OPENRIG_IDENTITY_POLL_INTERVAL_MS", "");
    vi.stubEnv("OPENRIG_URL", "");
    vi.stubEnv("RIGGED_URL", "");
    await runSet(key, value, true);
    const out = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    vi.unstubAllEnvs();
    expect(out).toContain(`the running daemon applies '${key}' within about a second unless its own environment sets it; rig ps --resources shows the cadence it is using.`);
    expect(out).not.toMatch(/restart/i);
  });

  it("a poll key masked by this shell's environment says the daemon's own environment decides", async () => {
    vi.stubEnv("OPENRIG_SEAT_POLL_INTERVAL_MS", "1500");
    vi.stubEnv("OPENRIG_URL", "");
    vi.stubEnv("RIGGED_URL", "");
    await runSet("daemon.seat_poll_interval_ms", "2000", true);
    const out = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    vi.unstubAllEnvs();
    expect(out).toContain("unless its own environment sets it, as this shell's does");
  });

  it.each([["no environment value", ""], ["an environment value in this shell", "1500"]])(
    "with OPENRIG_URL naming the daemon, a poll key's notice (%s) names the file it saved, not a claim that daemon applies it",
    async (_case, envValue) => {
      vi.stubEnv("OPENRIG_SEAT_POLL_INTERVAL_MS", envValue);
      vi.stubEnv("OPENRIG_URL", "http://10.20.30.40:7433/");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweepc-"));
      const file = path.join(dir, "config.json");
      try {
        await configCommand(file, { probeDaemonRunning: async () => true }).parseAsync(["node", "rig", "set", "daemon.seat_poll_interval_ms", "2000"]);
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(dir, { recursive: true, force: true });
      }
      const out = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(out).toContain(`note: this saved 'daemon.seat_poll_interval_ms' in ${file}; the daemon at http://10.20.30.40:7433 (OPENRIG_URL) `
        + "applies it within about a second only if that is the config.json it reads and its own environment doesn't set it, "
        + "so for a daemon on another machine, set it there.");
      expect(out).not.toContain("the running daemon applies");
    });

  it.each([["daemon.port", "9999"], ["terminal.tmux_server", "isolated"]])(
    "with OPENRIG_URL naming the daemon, boot-only %s's notice names the file it saved, not a restart here that applies it",
    async (key, value) => {
      vi.stubEnv("OPENRIG_URL", "http://10.20.30.40:7433");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sweepc-"));
      const file = path.join(dir, "config.json");
      try {
        await configCommand(file, { probeDaemonRunning: async () => true }).parseAsync(["node", "rig", "set", key, value]);
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(dir, { recursive: true, force: true });
      }
      const out = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(out).toContain(`note: this saved '${key}' in ${file}; '${key}' is read at daemon boot, so the daemon at http://10.20.30.40:7433 `
        + "(OPENRIG_URL) uses it after its next restart only if that is the config.json it reads and its own environment doesn't set it; "
        + "for a daemon on another machine, set it there and restart it there.");
      expect(out).not.toContain("the running daemon keeps its current value");
      expect(out).not.toContain("rig daemon stop && rig daemon start");
      if (key === "terminal.tmux_server") expect(out).toContain("surviving sessions keep their previous server");
    });

  it("a non-boot key prints NO notice; boot key with daemon down prints NO notice", async () => {
    await runSet("workspace.root", "/tmp/x", true);
    await runSet("daemon.port", "9999", false);
    const out = errSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(out).not.toMatch(/restart/i);
  });
});
