// OPR.0.3.4.3 — rig reconcile-session CLI.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createProgram } from "../src/index.js";
import http from "node:http";
import { Command } from "commander";
import { reconcileSessionCommand } from "../src/commands/reconcile-session.js";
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

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await fn();
      return { logs, exitCode: process.exitCode };
    } finally {
      console.log = origLog; console.error = origErr; process.exitCode = origExitCode;
    }
}

const OK_RESPONSE = {
  ok: true,
  result: {
    rigId: "rig-1",
    rigName: "my-rig",
    nodeId: "node-1",
    logicalId: "dev.impl",
    sessionName: "dev-impl@my-rig",
    sessionId: "sess-2",
    projectionDrift: ['runtime unverified: pane command "zsh" does not confirm runtime "claude-code"'],
    continuity: "unverified",
  },
};

describe("rig reconcile-session", () => {
  let server: http.Server;
  let port: number;
  let lastBody: Record<string, unknown> | null = null;
  const requests: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? "");
      let body = "";
      req.on("data", (c: Buffer) => { body += c; });
      req.on("end", () => {
        requests.push(url);
        if (url.endsWith("/repair-launch-ownership") && !url.includes("old-daemon")) {
          lastBody = JSON.parse(body || "{}");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { ...OK_RESPONSE.result, mode: "repair-launch-ownership",
            launchOwnership: { kept: true, launchedSessionId: "sess-1" } } }));
          return;
        }
        if (url.endsWith("/repair-missing-pane") && !url.includes("old-daemon")) {
          lastBody = JSON.parse(body || "{}");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, result: { ...OK_RESPONSE.result, mode: "repair-missing-pane", pane: "%1" } }));
          return;
        }
        if (req.method === "POST" && url.includes("/reconcile")) {
          lastBody = JSON.parse(body || "{}");
          if (url.includes("dead-session")) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, code: "session_not_found", message: 'No live tmux session named "dead-session@my-rig".' }));
          } else {
            res.writeHead(200, { "Content-Type": "application/json" });
            const resumeMetadata = url.includes("capture-miss")
              ? { capture: { outcome: "skipped", reason: "not_obtained" }, status: "missing",
                  guidance: "After confirming the live conversation identity, pipe its verified token to rig seat set-resume-token dev-impl@my-rig --token-stdin --reason \"verified live conversation\"." }
              : url.includes("capture-ok") ? { capture: { outcome: "captured" }, status: "recorded" } : undefined;
            res.end(JSON.stringify({ ...OK_RESPONSE, result: { ...OK_RESPONSE.result, ...(resumeMetadata ? { resumeMetadata } : {}) } }));
          }
        } else {
          res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: false, error: "Not found" }));
        }
      });
    });
    await new Promise<void>((r) => { server.listen(0, "127.0.0.1", r); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  function runningDeps(): StatusDeps {
    return {
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => p === STATE_FILE
          ? JSON.stringify({ pid: 123, port, db: "t.sqlite", startedAt: "2026-06-11T00:00:00Z" } as DaemonState)
          : null),
        fetch: vi.fn(async () => ({ ok: true })),
      },
      clientFactory: (url) => new DaemonClient(url),
    };
  }

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(reconcileSessionCommand(runningDeps()).exitOverride());
    return prog;
  }

  it("reconciles and prints the no-relaunch/no-input line + honest drift + continuity", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "dev-impl@my-rig", "--no-launch"]);
    });
    const out = logs.join("\n");
    expect(out).toContain("Reconciled dev-impl@my-rig into rig my-rig");
    expect(out).toContain("no relaunch, no input sent");
    expect(out).toContain("node id unchanged");
    expect(out).toContain("Projection drift");
    expect(out).toContain("runtime unverified");
    expect(out).toContain("Conversation continuity: unverified");
    expect(exitCode).toBeUndefined();
  });

  it("forwards --rig/--node together in the body", async () => {
    lastBody = null;
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "dev-impl@my-rig", "--rig", "rig-1", "--node", "dev.impl"]);
    });
    expect(lastBody).toEqual({ rigId: "rig-1", logicalId: "dev.impl" });
  });

  it("rejects --rig without --node before contacting the daemon", async () => {
    lastBody = null;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "dev-impl@my-rig", "--rig", "rig-1"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("--rig and --node must be provided together");
    expect(lastBody).toBeNull();
  });

  it("daemon error -> honest message + exit 1", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "dead-session@my-rig"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("No live tmux session");
  });

  it("--json passes the outcome through", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "dev-impl@my-rig", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.ok).toBe(true);
    expect(parsed.result.continuity).toBe("unverified");
    expect(parsed.result.projectionDrift).toHaveLength(1);
  });

  it.each([false, true].flatMap(json => [false, true].map(captured => ({ json, captured }))))(
    "shows capture result and repair guidance without failing the binding (json=$json, captured=$captured)",
    async ({ json, captured }) => {
      const { logs, exitCode } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "reconcile-session", captured ? "capture-ok@my-rig" : "capture-miss@my-rig", "--no-launch", ...(json ? ["--json"] : [])]);
      });
      const output = logs.join("\n");
      expect(exitCode).toBeUndefined();
      if (json) {
        const result = JSON.parse(output);
        expect(result.ok).toBe(true);
        expect(result.result.resumeMetadata).toMatchObject({ status: captured ? "recorded" : "missing", capture: { outcome: captured ? "captured" : "skipped" } });
      } else {
        expect(output).toContain("Reconciled");
        expect(output).toContain(`Resume metadata: ${captured ? "recorded" : "missing"}`);
        expect(output).toContain(`capture: ${captured ? "captured" : "skipped"}`);
        if (!captured) expect(output).toContain("not_obtained");
      }
      if (!captured) {
        expect(output).toContain("After confirming the live conversation");
        expect(output).toContain("rig seat set-resume-token");
        expect(output).toContain("--token-stdin --reason");
        expect(output).not.toContain("timed out");
      } else expect(output).not.toContain("set-resume-token");
    },
  );

  it("wired via createProgram", async () => {
    const program = createProgram();
    expect(program.commands.find((c) => c.name() === "reconcile-session")).toBeDefined();
  });

  it("uses only the distinct repair endpoint and reports the retained session", async () => {
    requests.length = 0;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "dev-impl@my-rig", "--repair-missing-pane", "--no-launch"]);
    });
    expect(requests).toEqual(["/api/sessions/dev-impl@my-rig/repair-missing-pane"]);
    expect(lastBody).toEqual({});
    expect(logs.join("\n")).toContain("Repaired missing pane %1");
    expect(logs.join("\n")).toContain("session sess-2 retained");
    expect(logs.join("\n")).not.toContain("Reconciled");
    expect(exitCode).toBeUndefined();
  });
  it("requires explicit --no-launch for missing-pane repair before any request", async () => {
    requests.length = 0;
    const { exitCode, logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "dev-impl@my-rig", "--repair-missing-pane"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("--repair-missing-pane requires --no-launch");
    expect(requests).toEqual([]);
  });
  it("restores launch ownership through its own endpoint, and says what it kept", async () => {
    requests.length = 0;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "dev-impl@my-rig", "--repair-launch-ownership", "--no-launch"]);
    });
    expect(requests).toEqual(["/api/sessions/dev-impl@my-rig/repair-launch-ownership"]);
    expect(logs.join("\n")).toContain("Restored OpenRig's launch ownership of dev-impl@my-rig");
    expect(logs.join("\n")).toContain("with the launch records of sess-1; nothing launched, stopped or typed");
    expect(exitCode).toBeUndefined();
  });
  it("requires --no-launch for the launch-ownership repair, and one repair at a time, before any request", async () => {
    requests.length = 0;
    const first = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "dev-impl@my-rig", "--repair-launch-ownership"]);
    });
    expect(first.exitCode).toBe(1);
    expect(first.logs.join("\n")).toContain("--repair-launch-ownership requires --no-launch");
    const both = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "dev-impl@my-rig", "--repair-launch-ownership", "--repair-missing-pane", "--no-launch"]);
    });
    expect(both.exitCode).toBe(1);
    expect(both.logs.join("\n")).toContain("Choose one repair");
    expect(requests).toEqual([]);
  });
  it("an old daemon's 404 for the launch-ownership repair changes nothing and doesn't fall back to adoption", async () => {
    requests.length = 0;
    const { exitCode, logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "old-daemon@my-rig", "--repair-launch-ownership", "--no-launch"]);
    });
    expect(exitCode).toBe(1);
    expect(requests).toEqual(["/api/sessions/old-daemon@my-rig/repair-launch-ownership"]);
    expect(logs.join("\n")).toContain("This daemon does not support --repair-launch-ownership; nothing was changed.");
  });
  it.each([false, true])("explains an old daemon's 404 without retrying adoption (json=%s)", async json => {
    requests.length = 0;
    const { exitCode, logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "reconcile-session", "old-daemon@my-rig", "--repair-missing-pane", "--no-launch", ...(json ? ["--json"] : [])]);
    });
    expect(exitCode).toBe(1);
    expect(requests).toEqual(["/api/sessions/old-daemon@my-rig/repair-missing-pane"]);
    const output = json ? JSON.parse(logs.join("\n")).message : logs.join("\n");
    expect(output).toBe("This daemon does not support --repair-missing-pane; nothing was changed. Do not use plain reconcile-session for this repair: it adopts the session.");
    if (json) {
      expect(JSON.parse(logs.join("\n"))).toMatchObject({ ok: false, code: "repair_missing_pane_unsupported" });
      expect(JSON.parse(logs.join("\n")).error).toBeUndefined();
    }
  });
});
