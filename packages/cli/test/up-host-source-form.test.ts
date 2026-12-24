// `rig up --host` refuses --env and --name for a bare rig name, which the remote daemon restores from its own spec.
// A source written as a path (forward or backward slash, no extension) is a launch from a spec, so both options apply to it.
import { describe, it, expect, vi } from "vitest";
import { Command } from "commander";
import type { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

const remote = vi.hoisted(() => ({ calls: [] as Array<{ path: string; body: Record<string, unknown> }> }));
vi.mock("../src/remote-host-ops.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runRemoteHttpOp: vi.fn(async (_host: string, _method: string, path: string, body: Record<string, unknown>) => {
      remote.calls.push({ path, body });
      return { ok: true, failedStep: "none", data: { status: "completed", runId: "r", stages: [], errors: [], warnings: [] } };
    }),
  };
});

const { upCommand } = await import("../src/commands/up.js");

function lifecycleDeps(): LifecycleDeps {
  return {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => (p === STATE_FILE
      ? JSON.stringify({ pid: 123, port: 7433, db: "test.sqlite", startedAt: "2026-10-21T00:00:00Z" } as DaemonState)
      : null)),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

async function runUp(args: string[]) {
  const deps: StatusDeps = { lifecycleDeps: lifecycleDeps(), clientFactory: () => ({ post: vi.fn() } as unknown as DaemonClient) };
  const prog = new Command();
  prog.exitOverride();
  prog.addCommand(upCommand({ ...deps, preflightExec: async () => "" }));
  const logs: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.join(" ")); });
  const err = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { logs.push(a.join(" ")); });
  remote.calls.length = 0;
  process.exitCode = undefined;
  try {
    await prog.parseAsync(["node", "rig", "up", ...args, "--host", "vps-a"]);
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  return { logs: logs.join("\n"), exitCode };
}

describe("rig up --host with --env or --name", () => {
  const options = [
    { flag: "--env", args: ["--env", "DEBUG=1"] },
    { flag: "--name", args: ["--name", "renamed"] },
  ];

  describe.each(options)("$flag", ({ args }) => {
    it.each(["C:\\rigs\\demo", "rigs\\demo", "rigs/demo"])("a source written as a path (%s) is sent to the remote daemon as given", async (source) => {
      const { exitCode } = await runUp([source, ...args]);
      expect(exitCode).toBeUndefined();
      expect(remote.calls.filter((c) => c.path === "/api/up").map((c) => c.body["sourceRef"])).toEqual([source]);
    });

    it("a bare rig name is refused and nothing is sent", async () => {
      const { logs, exitCode } = await runUp(["demo", ...args]);
      expect(exitCode).toBe(1);
      expect(logs).toMatch(/--env applies to a new launch|--name over --host needs a spec path/);
      expect(remote.calls).toEqual([]);
    });
  });
});
