// rig daemon startup on --print and off --print stay read-only: --print prints the file and says the action didn't run.
// The mutating calls are replaced here, so a run of this file can never write, load or remove a real registration.
import { afterEach, expect, it, vi } from "vitest";
import { daemonCommand } from "../src/commands/daemon.js";
import type { LifecycleDeps } from "../src/daemon-lifecycle.js";

const control = vi.hoisted(() => ({
  turnStartupOn: vi.fn(async () => true),
  turnStartupOff: vi.fn(async () => true),
  realStartupFiles: vi.fn(() => ({ read: vi.fn(), write: vi.fn(), remove: vi.fn(), mkdirp: vi.fn() })),
}));
vi.mock("../src/daemon-startup-control.js", async (original) => ({ ...(await original<typeof import("../src/daemon-startup-control.js")>()), ...control }));

afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

const deps = (): LifecycleDeps => ({
  spawn: vi.fn() as unknown as LifecycleDeps["spawn"], fetch: vi.fn(), kill: vi.fn(() => true), readFile: vi.fn(() => null), writeFile: vi.fn(),
  removeFile: vi.fn(), exists: vi.fn(() => false), mkdirp: vi.fn(), openForAppend: vi.fn(() => 0), isProcessAlive: vi.fn(() => false),
  daemonManager: vi.fn(async () => ({ state: "none" as const })),
});

it.each(["on", "off"])("rig daemon startup %s --print prints the file, and nothing is stopped, written, loaded or removed", async (action) => {
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const lifecycle = deps();
  await daemonCommand(lifecycle).parseAsync(["startup", action, "--print"], { from: "user" });
  expect(control.turnStartupOn).not.toHaveBeenCalled();
  expect(control.turnStartupOff).not.toHaveBeenCalled();
  expect(control.realStartupFiles).not.toHaveBeenCalled();
  for (const call of [lifecycle.spawn, lifecycle.kill, lifecycle.writeFile, lifecycle.removeFile, lifecycle.daemonManager]) expect(call).not.toHaveBeenCalled();
  if (process.platform === "linux" || process.platform === "darwin") {
    expect(process.exitCode).toBeUndefined();
    expect(stdout.mock.calls.map((call) => String(call[0])).join("")).toMatch(process.platform === "linux" ? /^# The OpenRig daemon for OPENRIG_HOME=/ : /<plist version="1\.0">/);
    expect(stderr.mock.calls.map((call) => String(call[0]))).toContain(`--print only prints, so rig daemon startup ${action} didn't run: nothing was written, loaded, stopped or removed. To ${action === "on" ? "register it and hand it the daemon" : "unregister it and hand the daemon back to rig daemon start"}, run rig daemon startup ${action}.`);
  }
});
