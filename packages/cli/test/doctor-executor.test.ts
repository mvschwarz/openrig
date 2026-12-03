import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { doctorCommand } from "../src/commands/doctor.js";
import { TMUX_CAPTURE_PROBE_TIMEOUT_MS } from "../src/tmux-health.js";

const fixture = vi.hoisted(() => ({ home: "", exec: vi.fn() }));
vi.mock("node:child_process", async () => ({ ...await vi.importActual("node:child_process"), execSync: fixture.exec }));
vi.mock("../src/config-store.js", () => ({ ConfigStore: class {
  resolve() { return { daemon: { host: "127.0.0.1", port: 1 }, db: { path: path.join(fixture.home, "db.sqlite") }, transcripts: { enabled: false, path: path.join(fixture.home, "transcripts") } }; }
} }));
vi.mock("node:net", async () => {
  const actual = await vi.importActual<typeof import("node:net")>("node:net");
  class Socket {
    handlers = new Map<string, () => void>();
    setTimeout() {}
    on(event: string, fn: () => void) { this.handlers.set(event, fn); }
    connect() { this.handlers.get("error")?.(); }
    destroy() {}
  }
  return { ...actual, default: { ...actual, Socket } };
});
const originalExit = process.exitCode;
beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), "openrig-doctor-executor-"));
  vi.stubEnv("OPENRIG_HOME", fixture.home);
  vi.stubEnv("CODEX_HOME", path.join(fixture.home, "codex"));
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })));
  vi.spyOn(console, "log").mockImplementation(() => {});
  fixture.exec.mockReset().mockImplementation((command: string, options: { timeout?: number }) => {
    // Deterministic slow-success discriminator: a newly imposed deadline would
    // turn an otherwise successful existing tmux probe into a failure.
    if (command.startsWith("tmux ") && options.timeout !== undefined) throw new Error("ETIMEDOUT: synthetic slow successful probe");
    if (command === "tmux -V") return "tmux 3.4";
    if (command === "tmux show-options -gqv mouse") return "on";
    if (command === "cmux capabilities --json") return '{"capabilities":[]}';
    return "available";
  });
});
afterEach(() => {
  // execSync is entirely mocked: retire only captured probe homes with no real child.
  for (const [command, options] of fixture.exec.mock.calls) {
    const home = options?.env?.HOME;
    if (command.includes(" -L openrig-check-") && typeof home === "string"
      && path.basename(home).startsWith("openrig-capture-")
      && path.resolve(path.dirname(home)).toLowerCase() === path.resolve(tmpdir()).toLowerCase()) {
      rmSync(home, { recursive: true, force: true });
    }
  }
  rmSync(fixture.home, { recursive: true, force: true });
  process.exitCode = originalExit;
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
});

describe("doctor default executor", () => {
  it("keeps existing probes unbounded while bounding only the new provider calls and the tmux capture probe", async () => {
    await new Command().addCommand(doctorCommand()).parseAsync(["node", "rig", "doctor", "--json"]);
    const body = JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string);
    expect(body.checks.find((check: { name: string }) => check.name === "tmux").status).toBe("pass");
    const calls = fixture.exec.mock.calls as Array<[string, { timeout?: number }]>;
    // #980's capture probe runs on its own throwaway socket, and every one of its commands is bounded.
    const capture = calls.filter(([command]) => command.includes(" -L openrig-check-"));
    const emptyConfig = process.platform === "win32" ? "NUL" : "/dev/null";
    expect(capture.map(([command]) => command.replace(/openrig-check-\d+/, "openrig-check-N"))).toEqual([
      `tmux -L openrig-check-N -f ${emptyConfig} new-session -d -s check`, `tmux -L openrig-check-N -f ${emptyConfig} kill-server`]);
    expect(capture.every(([,options]) => options.timeout === TMUX_CAPTURE_PROBE_TIMEOUT_MS)).toBe(true);
    if (process.platform === "win32") {
      const warning = body.checks.find((check: { name: string }) => check.name === "tmux_capture_cleanup");
      expect(warning.status).toBe("skipped");
      expect(warning.message).toContain("termination was not confirmed");
      expect(warning.message).toContain("openrig-capture-");
    }
    const prior = calls.filter(([command]) => !/^(claude|codex) /.test(command) && !command.includes(" -L openrig-check-"));
    // rig_login_shell's login shell is a new probe, bounded as the openrig plugin bounds it (10 s).
    const login = calls.filter(([command]) => command.includes("__OPENRIG_LOGIN_PATH__"));
    expect(login.map(([, options]) => options.timeout)).toEqual([10_000]);
    const prior = calls.filter(([command]) => !/^(claude|codex) /.test(command) && !command.includes(" -L openrig-check-")
      && !command.includes("__OPENRIG_LOGIN_PATH__"));
    expect(prior.some(([command]) => command === "tmux list-sessions")).toBe(true);
    expect(prior.every(([,options]) => !Object.hasOwn(options, "timeout"))).toBe(true);
    const auth = calls.filter(([command]) => /^(claude|codex) /.test(command));
    expect(auth.map(([command]) => command)).toEqual(["claude --version", "claude auth status", "codex --version", "codex login status"]);
    expect(auth.every(([,options]) => options.timeout === 30_000)).toBe(true);
  });

  it("explains unused-provider login failures in human output without changing the exit rule", async () => {
    const delegate = fixture.exec.getMockImplementation()!;
    fixture.exec.mockImplementation((command: string, options: { timeout?: number }) => {
      if (command === "codex login status") throw new Error("Not logged in");
      return delegate(command, options);
    });
    await new Command().addCommand(doctorCommand()).parseAsync(["node", "rig", "doctor"]);
    const text = vi.mocked(console.log).mock.calls.map(call => call.join(" ")).join("\n");
    expect(text).toContain("[FAIL] codex_auth:");
    expect(text).toContain("A harness needs a login only when a seat you start runs on it. A built-in team can use one you didn't select: starter runs its reviewer on Codex.");
    expect(process.exitCode).toBe(1);
  });
});
