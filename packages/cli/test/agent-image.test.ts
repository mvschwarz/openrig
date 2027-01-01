// PL-016 hardening v0+1 — `rig agent-image create` --image-version flag
// regression test.
//
// Pins:
//   - --image-version <v> propagates as body.version on the snapshot POST
//   - --version on the per-command surface no longer shadows Commander's
//     global --version (creating a separate per-command name resolves
//     the collision; absence of `--version` as a per-command option is
//     the contract this test enforces)

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { agentImageCommand } from "../src/commands/agent-image.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";

function mockLifecycleDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    ...overrides,
  };
}

function runningState(port: number): DaemonState {
  return { pid: 123, port, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" };
}

function runningLifecycleDeps(port: number): LifecycleDeps {
  return mockLifecycleDeps({
    exists: vi.fn((p: string) => p === STATE_FILE),
    readFile: vi.fn((p: string) => {
      if (p === STATE_FILE) return JSON.stringify(runningState(port));
      return null;
    }),
    fetch: vi.fn(async () => ({ ok: true })),
  });
}

interface CapturedCall {
  method: string;
  url: string;
  body: string;
}

function createMockDaemon(
  captured: CapturedCall[],
  libraryState: { names: string[]; status?: number } = { names: [] },
) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/agent-images/library") {
      const status = libraryState.status ?? 200;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(
        status === 200
          ? libraryState.names.map((name) => ({ id: `agent-image:${name}:1`, name, version: "1" }))
          : { error: "agent_image_library_unavailable" },
      ));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/agent-images/snapshot") {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        captured.push({ method: req.method!, url: url.pathname, body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          imageId: "agent-image:test:2",
          imagePath: "/tmp/agent-images/test",
          manifest: { name: "test", version: "2", runtime: "claude-code" },
        }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return {
    server,
    close: () => new Promise<void>((r) => server.close(() => r())),
    listen: () => new Promise<number>((r) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        r(typeof addr === "object" && addr ? addr.port : 0);
      });
    }),
  };
}

describe("rig agent-image create — --image-version flag", () => {
  const captured: CapturedCall[] = [];
  const libraryState: { names: string[]; status?: number } = { names: [] };
  let srv: ReturnType<typeof createMockDaemon>;
  let port: number;

  beforeAll(async () => {
    srv = createMockDaemon(captured, libraryState);
    port = await srv.listen();
  });
  afterAll(async () => { await srv.close(); });

  it("--image-version <v> propagates as body.version on the snapshot POST", async () => {
    captured.length = 0;
    const program = new Command();
    program.exitOverride();
    program.addCommand(agentImageCommand({
      lifecycleDeps: runningLifecycleDeps(port),
      clientFactory: (url) => new DaemonClient(url),
    }));

    // Suppress console output for the test.
    const origLog = console.log;
    console.log = () => {};
    try {
      await program.parseAsync([
        "node", "rig", "agent-image", "create", "alice@rigA",
        "--name", "test",
        "--image-version", "2",
      ]);
    } finally {
      console.log = origLog;
    }

    expect(captured).toHaveLength(1);
    const body = JSON.parse(captured[0]!.body);
    expect(body.version).toBe("2");
    expect(body.name).toBe("test");
    expect(body.sourceSession).toBe("alice@rigA");
  });

  it("the per-command create command does NOT register --version (avoids Commander.js global collision)", () => {
    const cmd = agentImageCommand();
    const createCmd = cmd.commands.find((c) => c.name() === "create");
    expect(createCmd).toBeDefined();
    const optionNames = createCmd!.options.map((o) => o.long);
    // Must include --image-version (the rename target); must NOT include
    // --version (which Commander.js intercepts as the global version flag).
    expect(optionNames).toContain("--image-version");
    expect(optionNames).not.toContain("--version");
  });

  it("--lineage splits comma-separated parent names, preserves exact library names verbatim, and fails closed if library lookup fails", async () => {
    const runCreate = async (lineageArgs: string[], names: string[] = [], status = 200) => {
      captured.length = 0;
      libraryState.names = names;
      libraryState.status = status;
      const program = new Command();
      program.exitOverride();
      program.addCommand(agentImageCommand({
        lifecycleDeps: runningLifecycleDeps(port),
        clientFactory: (url) => new DaemonClient(url),
      }));
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const savedExit = process.exitCode;
      process.exitCode = undefined;
      try {
        await program.parseAsync([
          "node", "rig", "agent-image", "create", "alice@rigA",
          "--name", "child",
          "--lineage", ...lineageArgs,
        ]);
        return {
          exitCode: process.exitCode,
          stderr: err.mock.calls.flat().join(" "),
          body: captured.length === 1 ? JSON.parse(captured[0]!.body) as { lineage?: string[] } : null,
        };
      } finally {
        log.mockRestore();
        err.mockRestore();
        process.exitCode = savedExit;
        libraryState.names = [];
        libraryState.status = 200;
      }
    };

    const expectLineage = async (
      lineageArgs: string[],
      expected: string[] | undefined,
      names: string[] = [],
    ) => {
      const res = await runCreate(lineageArgs, names);
      expect(res.exitCode).toBeUndefined();
      expect(res.stderr).toBe("");
      expect(res.body).not.toBeNull();
      expect(res.body!.lineage).toEqual(expected);
    };

    await expectLineage(["base,mid"], ["base", "mid"], ["base", "mid"]);
    await expectLineage(["base, mid , ,leaf"], ["base", "mid", "leaf"], ["base", "mid", "leaf"]);
    await expectLineage(["base", "mid"], ["base", "mid"]);
    await expectLineage(["base,mid", "leaf"], ["base", "mid", "leaf"], ["base", "mid", "leaf"]);
    await expectLineage([" , "], undefined);

    // Literal library names containing commas or outer whitespace stay verbatim so evidence-guard matches them.
    await expectLineage(["base,mid"], ["base,mid"], ["base,mid"]);
    await expectLineage([" base "], [" base "], [" base "]);
    await expectLineage(["base,mid", "a,b"], ["base,mid", "a", "b"], ["base,mid", "a", "b"]);

    // If the library cannot be consulted to disambiguate a comma/whitespace entry, fail closed without capturing.
    const failed = await runCreate(["base,mid"], [], 503);
    expect(failed.exitCode).toBe(1);
    expect(failed.body).toBeNull();
    expect(failed.stderr).toContain("/api/agent-images/library");
  });
});

describe("rig agent-image list runtime filter", () => {
  it("warns for an unknown runtime while preserving the filtered JSON result", async () => {
    const get = vi.fn(async () => ({ status: 200, data: [{ name: "saved", runtime: "claude-code" }] }));
    const client = { get } as unknown as DaemonClient;
    const program = new Command().addCommand(agentImageCommand({ lifecycleDeps: runningLifecycleDeps(1), clientFactory: () => client }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await program.parseAsync(["node", "rig", "agent-image", "list", "--runtime", "codxe", "--json"]);
      expect(error.mock.calls.join("\n")).toContain("unknown runtime 'codxe'; known runtimes are claude-code, codex");
      expect(get).toHaveBeenCalledWith("/api/agent-images/library");
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual([]);
      expect(process.exitCode).toBeUndefined();
    } finally {
      log.mockRestore();
      error.mockRestore();
      process.exitCode = undefined;
    }
  });

  it("keeps the ordinary empty-list message for an unknown runtime", async () => {
    const get = vi.fn(async () => ({ status: 200, data: [{ name: "saved", runtime: "claude-code" }] }));
    const client = { get } as unknown as DaemonClient;
    const program = new Command().addCommand(agentImageCommand({ lifecycleDeps: runningLifecycleDeps(1), clientFactory: () => client }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await program.parseAsync(["node", "rig", "agent-image", "list", "--runtime", "newer-runtime"]);
      expect(error.mock.calls.join("\n")).toContain("unknown runtime 'newer-runtime'");
      expect(get).toHaveBeenCalledWith("/api/agent-images/library");
      expect(log.mock.calls.join("\n")).toContain("No agent images.");
      expect(process.exitCode).toBeUndefined();
    } finally {
      log.mockRestore();
      error.mockRestore();
      process.exitCode = undefined;
    }
  });

  it("keeps filtering valid runtimes in JSON output", async () => {
    const get = vi.fn(async () => ({ status: 200, data: [
      { name: "first", runtime: "claude-code" },
      { name: "second", runtime: "codex" },
    ] }));
    const client = { get } as unknown as DaemonClient;
    const program = new Command().addCommand(agentImageCommand({ lifecycleDeps: runningLifecycleDeps(1), clientFactory: () => client }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await program.parseAsync(["node", "rig", "agent-image", "list", "--runtime", "codex", "--json"]);
      expect(get).toHaveBeenCalledWith("/api/agent-images/library");
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual([{ name: "second", runtime: "codex" }]);
      expect(process.exitCode).toBeUndefined();
    } finally {
      log.mockRestore();
      process.exitCode = undefined;
    }
  });
});

describe("rig agent-image prune", () => {
  async function prune(...flags: string[]): Promise<{ sent: unknown; output: string }> {
    let sent: unknown;
    const client = {
      post: async (_path: string, body: { dryRun: boolean; force: boolean }) => {
        sent = body;
        return { status: 200, data: body.dryRun
          ? { dryRun: true, protected: [{ imageName: "golden", imageVersion: "1", reasons: ["pinned"], references: [] }], evictable: [] }
          : { dryRun: false, forced: body.force, deleted: ["agent-image:golden:1"], errors: [] } };
      },
    } as unknown as DaemonClient;
    const program = new Command().addCommand(agentImageCommand({ lifecycleDeps: runningLifecycleDeps(1), clientFactory: () => client }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await program.parseAsync(["node", "rig", "agent-image", "prune", ...flags]);
      return { sent, output: log.mock.calls.join("\n") };
    } finally {
      log.mockRestore();
    }
  }

  it("--dry-run previews even with --force, and says what --force would delete", async () => {
    const { sent, output } = await prune("--dry-run", "--force");
    expect(sent).toEqual({ dryRun: true, force: true });
    expect(output).toContain("(dry-run) 1 protected, 0 evictable");
    expect(output).toContain("--force deletes these too");
  });

  it.each([
    [[], { dryRun: true, force: false }],
    [["--dry-run"], { dryRun: true, force: false }],
    [["--force"], { dryRun: false, force: true }],
  ])("%j keeps its meaning", async (flags, expected) => {
    expect((await prune(...flags)).sent).toEqual(expected);
  });
});
