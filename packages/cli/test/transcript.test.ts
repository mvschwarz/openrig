import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { transcriptCommand } from "../src/commands/transcript.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function mockLifecycleDeps(): LifecycleDeps {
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
  };
}

function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try { await fn(); } finally { console.log = origLog; console.error = origErr; }
    const exitCode = process.exitCode;
    process.exitCode = origExitCode;
    resolve({ logs, exitCode });
  });
}

function runningDeps(port: number): StatusDeps {
  return {
    lifecycleDeps: {
      ...mockLifecycleDeps(),
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-03-31T00:00:00Z" } as DaemonState);
        return null;
      }),
      fetch: vi.fn(async () => ({ ok: true })),
    },
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

describe("Transcript CLI", () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? "");
      if (url.startsWith("/api/transcripts/dev-impl@my-rig/tail")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session: "dev-impl@my-rig", lines: 10, content: "line1\nline2\nline3\n" }));
      } else if (url.startsWith("/api/transcripts/dev-impl@thick-rig/tail")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        const many = Array.from({ length: 12 }, (_, i) => `content line ${i}`).join("\n");
        res.end(JSON.stringify({ session: "dev-impl@thick-rig", lines: 12, content: many }));
      } else if (url.startsWith("/api/transcripts/dev-impl@long-rig/tail")) {
        // A long transcript: the tail route returns the last `lines` lines it was asked for.
        const lines = Number(new URL(url, "http://x").searchParams.get("lines"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ content: Array.from({ length: lines }, (_, i) => `long line ${i}`).join("\n") + "\n" }));
      } else if (url.startsWith("/api/transcripts/dev-impl@paragraph-rig/tail")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ content: "\n# Result\n\nFirst paragraph.\n\n\nSecond paragraph.\n```python\nx = 1\n\nprint(x)\n```\nDone.\n" }));
      } else if (url === "/api/transcripts/dev-impl@my-rig/grep?pattern=") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session: "dev-impl@my-rig", pattern: "", matches: ["first line", "last line"] }));
      } else if (url === "/api/transcripts/dev-impl@older-rig/grep?pattern=") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing required query parameter: pattern" }));
      } else if (url.startsWith("/api/transcripts/dev-impl@my-rig/grep")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session: "dev-impl@my-rig", pattern: "decision", matches: ["decision made", "decision final"] }));
      } else if (url.startsWith("/api/transcripts/nonexistent/")) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Session 'nonexistent' not found. Check session names with: rig ps --nodes" }));
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(transcriptCommand(runningDeps(port)));
    return prog;
  }

  it("--json prints a structured error to stdout when the local daemon is stopped", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    const clientFactory = vi.fn();
    const command = transcriptCommand({
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        fetch: vi.fn(async () => { throw new Error("connection refused"); }),
      },
      clientFactory,
    });

    try {
      await command.parseAsync(["dev-impl@my-rig", "--json"], { from: "user" });
      expect(process.exitCode).toBe(1);
      expect(clientFactory).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({
        error: { fact: expect.any(String), consequence: expect.any(String), action: expect.any(String) },
      });
      expect(error).not.toHaveBeenCalled();
    } finally {
      process.exitCode = originalExitCode;
      log.mockRestore();
      error.mockRestore();
    }
  });

  it("--tail prints tail content", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "transcript", "dev-impl@my-rig", "--tail", "10"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("line1");
    expect(output).toContain("line2");
  });

  it("preserves leading, consecutive and interior transcript blank lines", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "transcript", "dev-impl@paragraph-rig"]);
    });
    expect(logs.join("\n") + "\n").toBe("\n# Result\n\nFirst paragraph.\n\n\nSecond paragraph.\n```python\nx = 1\n\nprint(x)\n```\nDone.\n");
  });

  it("thin transcript emits the fullscreen-renderer point-of-use note (OPR.0.5.3.1 item 4)", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "transcript", "dev-impl@my-rig", "--tail", "10"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("line1"); // content still printed
    expect(output).toContain("CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN"); // names the lever
    expect(output.toLowerCase()).toContain("fullscreen renderer"); // names the cause
  });

  it("a healthy (non-thin) transcript does NOT emit the renderer note", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "transcript", "dev-impl@thick-rig", "--tail", "10"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("content line 0");
    expect(output).not.toContain("CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN");
  });

  it("a small --tail of a long transcript does NOT emit the renderer note", async () => {
    for (const tail of ["5", "3", "1"]) {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "transcript", "dev-impl@long-rig", "--tail", tail]);
      });
      const output = logs.join("\n");
      expect(output).toContain("long line 0");
      expect(output).not.toContain("line(s) captured");
    }
  });

  it("a thin transcript read with the default tail still emits the renderer note", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "transcript", "dev-impl@my-rig"]);
    });
    expect(logs.join("\n")).toContain("only 3 line(s) captured");
  });

  it("an empty --grep still takes precedence over --tail", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["transcript", "dev-impl@my-rig", "--grep", "", "--tail", "1"], { from: "user" });
    });
    expect(exitCode).toBeUndefined();
    expect(logs).toEqual(["first line", "last line"]);
  });

  it("surfaces an older daemon's 400 for an empty --grep", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["transcript", "dev-impl@older-rig", "--grep", ""], { from: "user" });
    });
    expect(exitCode).toBe(1);
    expect(logs).toEqual(["Missing required query parameter: pattern"]);
  });

  it("--grep prints matching lines", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "transcript", "dev-impl@my-rig", "--grep", "decision"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("decision made");
    expect(output).toContain("decision final");
  });

  it("--json prints raw JSON", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "transcript", "dev-impl@my-rig", "--tail", "10", "--json"]);
    });
    const output = logs.join("\n");
    const parsed = JSON.parse(output);
    expect(parsed.session).toBe("dev-impl@my-rig");
    expect(parsed.content).toContain("line1");
  });

  it("404 response prints guidance and exits non-zero", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "transcript", "nonexistent", "--tail", "10"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("not found");
    expect(output).toContain("rig ps");
    expect(exitCode).toBe(1);
  });

  it("--tail and --grep together uses grep (precedence)", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "transcript", "dev-impl@my-rig", "--tail", "10", "--grep", "decision"]);
    });
    const output = logs.join("\n");
    // grep mode: should show matched lines, not tail content
    expect(output).toContain("decision made");
  });

  it("sends exactly 50 lines for non-positive --tail values", async () => {
    for (const tail of ["0", "-1"]) {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "transcript", "dev-impl@long-rig", `--tail=${tail}`]);
      });
      // The fixture generates exactly as many lines as the request asks for:
      // line 49 present and line 50 absent pins the wire value at lines=50.
      const output = logs.join("\n");
      expect(output).toContain("long line 49");
      expect(output).not.toContain("long line 50");
    }
  });
});
