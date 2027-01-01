// openrig#5910 — `rig workspace register` CLI subcommand tests.
//
// Mirrors workspace-doctor-cli.test.ts's pattern: vi.mock daemon-lifecycle to
// skip the live status probe; clientFactory delivers stub HTTP responses.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { workspaceCommand, type WorkspaceDeps } from "../src/commands/workspace.js";
import { getDaemonStatus, type LifecycleDeps } from "../src/daemon-lifecycle.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

function makeDeps(response: { status: number; data: unknown }): {
  deps: WorkspaceDeps;
  post: ReturnType<typeof vi.fn>;
} {
  const post = vi.fn(async (_path: string, _body: unknown) => response);
  return {
    post,
    deps: {
      lifecycleDeps: {} as LifecycleDeps,
      clientFactory: () => ({ post, get: vi.fn(), getText: vi.fn(), postText: vi.fn() }) as unknown as ReturnType<WorkspaceDeps["clientFactory"]>,
    },
  };
}

function captureStdout(): { logs: string[]; restore: () => void } {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")); };
  return { logs, restore: () => { console.log = original; } };
}

let originalExitCode: number | string | undefined;
beforeEach(() => { originalExitCode = process.exitCode; process.exitCode = 0; });
afterEach(() => { process.exitCode = originalExitCode; });

describe("rig workspace register — request shape", () => {
  it("POSTs dir (resolved absolute), rigName and plan to /api/workspace/register", async () => {
    const { deps, post } = makeDeps({
      status: 200,
      data: { status: "registered", projectId: "my-app", projectRoot: "/abs/my-app", catalogPath: "/ws/workspace.yaml" },
    });
    const out = captureStdout();
    try {
      await workspaceCommand(deps).parseAsync(["node", "rig", "register", "./my-app", "--rig", "my-rig"]);
    } finally {
      out.restore();
    }
    expect(post).toHaveBeenCalledWith("/api/workspace/register", {
      dir: expect.stringMatching(/\/my-app$/) as unknown as string,
      rigName: "my-rig",
      plan: false,
    }, expect.anything());
    expect(process.exitCode).toBe(0);
  });

  it("--plan forwards plan: true", async () => {
    const { deps, post } = makeDeps({
      status: 200,
      data: { status: "registered", projectId: "my-app", projectRoot: "/abs/my-app", catalogPath: "/ws/workspace.yaml", planned: true },
    });
    const out = captureStdout();
    try {
      await workspaceCommand(deps).parseAsync(["node", "rig", "register", "/abs/my-app", "--plan"]);
    } finally {
      out.restore();
    }
    expect(post).toHaveBeenCalledWith("/api/workspace/register", { dir: "/abs/my-app", rigName: undefined, plan: true }, expect.anything());
  });

  it("sends the operator bearer when one is configured, same as plan mode", async () => {
    const original = process.env.OPENRIG_AUTH_BEARER_TOKEN;
    process.env.OPENRIG_AUTH_BEARER_TOKEN = "secret-op-token";
    try {
      const { deps, post } = makeDeps({
        status: 200,
        data: { status: "registered", projectId: "my-app", projectRoot: "/abs/my-app", catalogPath: "/ws/workspace.yaml" },
      });
      const out = captureStdout();
      try {
        await workspaceCommand(deps).parseAsync(["node", "rig", "register", "/abs/my-app"]);
      } finally {
        out.restore();
      }
      expect(post).toHaveBeenCalledWith(
        "/api/workspace/register",
        expect.anything(),
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer secret-op-token" }) }),
      );
      const out2 = captureStdout();
      try {
        await workspaceCommand(deps).parseAsync(["node", "rig", "register", "/abs/my-app", "--plan"]);
      } finally {
        out2.restore();
      }
      expect(post).toHaveBeenLastCalledWith(
        "/api/workspace/register",
        expect.anything(),
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer secret-op-token" }) }),
      );
    } finally {
      if (original === undefined) delete process.env.OPENRIG_AUTH_BEARER_TOKEN;
      else process.env.OPENRIG_AUTH_BEARER_TOKEN = original;
    }
  });
});

describe("rig workspace register — exit codes and output", () => {
  it("exits 0 on registered, with a human line naming the catalog path", async () => {
    const { deps } = makeDeps({
      status: 200,
      data: { status: "registered", projectId: "my-app", projectRoot: "/abs/my-app", catalogPath: "/ws/workspace.yaml" },
    });
    const out = captureStdout();
    try {
      await workspaceCommand(deps).parseAsync(["node", "rig", "register", "/abs/my-app"]);
    } finally {
      out.restore();
    }
    expect(process.exitCode).toBe(0);
    expect(out.logs.join("\n")).toMatch(/Registered 'my-app'.*\/ws\/workspace\.yaml/);
  });

  it("exits 0 on already_registered", async () => {
    const { deps } = makeDeps({
      status: 200,
      data: { status: "already_registered", projectId: "my-app", projectRoot: "/abs/my-app", catalogPath: "/ws/workspace.yaml" },
    });
    const out = captureStdout();
    try {
      await workspaceCommand(deps).parseAsync(["node", "rig", "register", "/abs/my-app"]);
    } finally {
      out.restore();
    }
    expect(process.exitCode).toBe(0);
  });

  it("exits non-zero on a conflict, printing the detail line", async () => {
    const { deps } = makeDeps({
      status: 409,
      data: { status: "conflict", projectId: "my-app", detail: "project id 'my-app' is already registered with a different root" },
    });
    const out = captureStdout();
    const originalErr = console.error;
    const errs: string[] = [];
    console.error = (...args: unknown[]) => { errs.push(args.join(" ")); };
    try {
      await workspaceCommand(deps).parseAsync(["node", "rig", "register", "/abs/my-app"]);
    } finally {
      out.restore();
      console.error = originalErr;
    }
    expect(process.exitCode).toBe(1);
    expect(errs.join("\n")).toContain("already registered with a different root");
  });

  it("--json reports a stopped daemon on stdout without posting", async () => {
    vi.mocked(getDaemonStatus).mockResolvedValueOnce({ state: "stopped" });
    const { deps, post } = makeDeps({ status: 200, data: {} });
    const out = captureStdout();
    try {
      await workspaceCommand(deps).parseAsync(["register", "/abs/my-app", "--json"], { from: "user" });
    } finally {
      out.restore();
    }
    expect(JSON.parse(out.logs.join("\n"))).toMatchObject({ ok: false, error: { code: "daemon_not_running" } });
    expect(post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
