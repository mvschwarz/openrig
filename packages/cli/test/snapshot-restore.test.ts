import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createProgram } from "../src/index.js";
import http from "node:http";
import { Command } from "commander";
import { snapshotCommand } from "../src/commands/snapshot.js";
import { restoreCommand } from "../src/commands/restore.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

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

function captureLogs(fn: () => Promise<void>): Promise<string[]> {
  return new Promise(async (resolve) => {
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try { await fn(); } finally {
      console.log = origLog;
      console.error = origErr;
    }
    resolve(logs);
  });
}

function runningState(port: number): DaemonState {
  return { pid: 123, port, db: "test.sqlite", startedAt: "2026-03-24T00:00:00Z" };
}

function runningDeps(port: number): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(runningState(port));
        return null;
      }),
      fetch: vi.fn(async () => ({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

function stoppedDeps(): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn(async () => { throw new Error("refused"); }),
    }),
    clientFactory: vi.fn() as unknown as StatusDeps["clientFactory"],
  };
}

function unhealthyDeps(): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(runningState(7433));
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(async () => { throw new Error("refused"); }),
    }),
    clientFactory: vi.fn() as unknown as StatusDeps["clientFactory"],
  };
}

// Mock daemon server
function createMockDaemon() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");

    // GET /api/rigs/summary: `snapshot list` needs the rig list before it reads a rig's snapshots.
    if (req.method === "GET" && url.pathname === "/api/rigs/summary") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ id: "rig-1", name: "rig-one" }]));
      return;
    }

    // POST /api/rigs/:rigId/snapshots
    if (req.method === "POST" && url.pathname.match(/^\/api\/rigs\/[^/]+\/snapshots$/)) {
      const rigId = url.pathname.split("/")[3]!;
      if (rigId === "missing") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "rig not found" }));
        return;
      }
      if (rigId === "broken") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
        return;
      }
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "snap-new-123" }));
      return;
    }

    // GET /api/rigs/:rigId/snapshots
    if (req.method === "GET" && url.pathname.match(/^\/api\/rigs\/[^/]+\/snapshots$/)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([
        { id: "snap-1", kind: "manual", status: "complete", createdAt: "2026-03-24 01:00:00" },
        { id: "snap-2", kind: "auto", status: "complete", createdAt: "2026-03-24 02:00:00" },
      ]));
      return;
    }

    // POST /api/rigs/:rigId/restore/:snapshotId
    if (req.method === "POST" && url.pathname.match(/^\/api\/rigs\/[^/]+\/restore\/[^/]+$/)) {
      const parts = url.pathname.split("/");
      const snapshotId = parts[5]!;
      if (snapshotId === "missing") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "snapshot not found" }));
        return;
      }
      if (snapshotId === "locked") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "restore in progress" }));
        return;
      }
      if (snapshotId === "running") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Rig rig-1 must be stopped before restore" }));
        return;
      }
      if (snapshotId === "unusable") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Snapshot unusable is not structurally restore-usable", code: "snapshot_unusable" }));
        return;
      }
      if (snapshotId === "blocked") {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          error: "Restore pre-validation failed; no restore mutation was attempted.",
          code: "pre_restore_validation_failed",
          snapshotId: "blocked",
          preRestoreSnapshotId: null,
          rigResult: "not_attempted",
          nodes: [],
          warnings: [],
          blockers: [{
            code: "required_startup_file_missing",
            severity: "critical",
            logicalId: "worker",
            path: "/workspace/app/STARTUP.md",
            message: "Required startup file is missing for worker: /workspace/app/STARTUP.md",
            remediation: "Restore the missing startup file or capture a new snapshot before retrying restore.",
          }],
        }));
        return;
      }
      if (snapshotId === "failed-node") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          rigResult: "partially_restored",
          nodes: [
            { nodeId: "n1", logicalId: "orchestrator", status: "resumed" },
            {
              nodeId: "n2",
              logicalId: "worker",
              status: "failed",
              canonicalSessionName: "worker@test-rig",
              tmuxAttachCommand: "tmux attach -t worker@test-rig",
              cwd: "/workspace/app",
              recoveryGuidance: {
                summary: "Try native Claude resume first, then fall back to the workspace-local picker if needed.",
                commands: ["claude --resume abc-123", "cd /workspace/app", "claude --resume"],
                notes: ["Look for session name: worker@test-rig", "Choose the full conversation option, not summary."],
              },
            },
          ],
        }));
        return;
      }
      if (snapshotId === "partial-fresh") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          rigResult: "partially_restored",
          nodes: [
            { nodeId: "n1", logicalId: "worker", status: "fresh" },
          ],
        }));
        return;
      }
      // OPR.0.3.4.6 — five-term cross-surface guard for the rig restore CLI surface.
      if (snapshotId === "five-term") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          rigResult: "partially_restored",
          nodes: [
            { nodeId: "n1", logicalId: "a", status: "resumed" },
            { nodeId: "n2", logicalId: "b", status: "fresh-primed" },
            { nodeId: "n3", logicalId: "c", status: "awaiting-decision", error: "no token" },
            { nodeId: "n4", logicalId: "d", status: "attention_required" },
            { nodeId: "n5", logicalId: "e", status: "failed" },
          ],
        }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        rigResult: "fully_restored",
        nodes: [
          { nodeId: "n1", logicalId: "orchestrator", status: "resumed" },
          { nodeId: "n2", logicalId: "worker", status: "rebuilt" },
        ],
        attachCommand: "tmux attach -t orch-lead@test-rig",
      }));
      return;
    }

    // healthz
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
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

describe("rig snapshot + restore", () => {
  let srv: ReturnType<typeof createMockDaemon>;
  let port: number;

  beforeAll(async () => {
    srv = createMockDaemon();
    port = await srv.listen();
  });
  afterAll(async () => { await srv.close(); });

  // Test 1: snapshot create succeeds, prints ID
  it("snapshot create: prints snapshot ID", async () => {
    const program = new Command();
    program.addCommand(snapshotCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "rig-1"]));
    const output = logs.join("\n");
    expect(output).toContain("snap-new-123");
    // NS-T14: handoff includes restore instruction
    expect(output).toContain("To restore:");
    expect(output).toContain("rig restore snap-new-123 --rig rig-1");
  });

  it("snapshot create: sends an explicit intended-seat roster", async () => {
    const post = vi.fn(async () => ({ status: 201, data: { id: "snap-explicit" } }));
    const deps: StatusDeps = {
      ...runningDeps(port),
      clientFactory: () => ({ post } as unknown as DaemonClient),
    };
    const program = new Command();
    program.addCommand(snapshotCommand(deps));

    await captureLogs(() => program.parseAsync([
      "node", "rig", "snapshot", "rig-1", "--intended-seats", "dev.lead,dev.qa",
    ]));

    expect(post).toHaveBeenCalledWith(
      "/api/rigs/rig-1/snapshots",
      { intendedSeats: ["dev.lead", "dev.qa"] },
    );
  });

  // Test 2: snapshot create 404
  it("snapshot create: rig not found (404) -> error", async () => {
    const program = new Command();
    program.addCommand(snapshotCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "missing"]));
    expect(logs.join("\n")).toMatch(/not found/i);
  });

  // Test 3: snapshot list formatted table
  it("snapshot list: formatted table output", async () => {
    const program = new Command();
    program.addCommand(snapshotCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "list", "rig-1"]));
    const output = logs.join("\n");
    expect(output).toContain("snap-1");
    expect(output).toContain("snap-2");
    expect(output).toContain("manual");
    expect(output).toContain("complete");
  });

  // Test 4: restore prints per-node status
  it("restore: prints per-node status", async () => {
    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "snap-1", "--rig", "rig-1"]));
    const output = logs.join("\n");
    expect(output).toContain("Rig result: fully_restored");
    expect(output).toContain("orchestrator");
    expect(output).toContain("resumed");
    expect(output).toContain("worker");
    expect(output).toContain("rebuilt");
    // NS-T14: handoff includes attach command
    expect(output).toContain("Attach:");
    expect(output).toContain("tmux attach -t orch-lead@test-rig");
  });

  // Test 5: restore with failed node -> non-zero exit
  it("restore: node failure sets exit code 1", async () => {
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "failed-node", "--rig", "rig-1"]));

    expect(logs.join("\n")).toContain("worker");
    expect(logs.join("\n")).toContain("failed");
    expect(logs.join("\n")).toContain("Recovery guidance:");
    expect(logs.join("\n")).toContain("tmux attach -t worker@test-rig");
    expect(logs.join("\n")).toContain("$ claude --resume abc-123");
    expect(logs.join("\n")).toContain("Choose the full conversation option, not summary.");
    expect(process.exitCode).toBe(1);

    process.exitCode = savedExitCode;
  });

  it("restore: partial rig result sets exit code 1 even without failed nodes", async () => {
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "partial-fresh", "--rig", "rig-1"]));

    const output = logs.join("\n");
    expect(output).toContain("Rig result: partially_restored");
    expect(output).toContain("worker");
    expect(output).toContain("fresh");
    expect(process.exitCode).toBe(1);

    process.exitCode = savedExitCode;
  });

  it("restore: validation blocked response prints not_attempted blockers", async () => {
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "blocked", "--rig", "rig-1"]));

    const output = logs.join("\n");
    expect(output).toContain("Rig result: not_attempted");
    expect(output).toContain("Required startup file is missing");
    expect(output).toContain("/workspace/app/STARTUP.md");
    expect(output).toContain("Restore the missing startup file");
    expect(process.exitCode).toBe(1);

    process.exitCode = savedExitCode;
  });

  // OPR.0.3.4.6 — cross-surface regression guard: rig restore CLI surface.
  // All five terms render distinctly and attention_required/awaiting-decision
  // with partially_restored -> exit 1, never exit 0.
  it("OPR.0.3.4.6 guard: rig restore renders all five terms distinctly + exit 1 for partially_restored", async () => {
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;

    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "five-term", "--rig", "rig-1"]));

    const output = logs.join("\n");
    expect(output).toContain("a: resumed");
    expect(output).toContain("b: fresh-primed");
    expect(output).toContain("c: awaiting-decision");
    expect(output).toContain("d: attention_required");
    expect(output).toContain("e: failed");
    expect(output).toContain("partially_restored");
    expect(process.exitCode).toBe(1);

    process.exitCode = savedExitCode;
  });

  // Test 6: restore snapshot not found (404)
  it("restore: snapshot not found (404) -> error", async () => {
    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "missing", "--rig", "rig-1"]));
    expect(logs.join("\n")).toMatch(/not found/i);
    // The hint must be a command `rig snapshot list` accepts (it takes the rig id positionally).
    const hint = /List snapshots with: rig (.+)$/m.exec(logs.join("\n"))?.[1];
    expect(hint).toBe("snapshot list rig-1");
    const list = new Command();
    list.exitOverride();
    list.addCommand(snapshotCommand(runningDeps(port)));
    const listed = await captureLogs(() => list.parseAsync(["node", "rig", ...hint!.split(" ")]));
    expect(listed.join("\n")).toContain("snap-1");
  });

  // Test 7: restore in progress (409)
  it("restore: in progress (409) -> error", async () => {
    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "locked", "--rig", "rig-1"]));
    expect(logs.join("\n")).toMatch(/in progress/i);
  });

  it("restore: running rig conflict (409) -> prints server message", async () => {
    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "running", "--rig", "rig-1"]));
    expect(logs.join("\n")).toMatch(/stopped before restore/i);
  });

  it("restore: unusable snapshot conflict does not prescribe stopping the rig", async () => {
    const program = new Command();
    program.addCommand(restoreCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "unusable", "--rig", "rig-1"]));
    const output = logs.join("\n");
    expect(output).toMatch(/not structurally restore-usable/i);
    expect(output).toMatch(/choose a different snapshot/i);
    expect(output).not.toMatch(/stop the rig/i);
  });

  // Test 8: snapshot with daemon stopped -> no HTTP
  it("snapshot: daemon stopped -> 'not running', no HTTP", async () => {
    const deps = stoppedDeps();
    const program = new Command();
    program.addCommand(snapshotCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "rig-1"]));
    expect(logs.join("\n")).toMatch(/not running/i);
    expect(deps.clientFactory).not.toHaveBeenCalled();
  });

  // Test 9: restore with a busy daemon (process alive, health check failing) -> the real request runs.
  // Changed: this used to refuse with no HTTP. A busy daemon is not refused; its answer decides.
  it("restore: busy daemon -> the real request is made", async () => {
    const post = vi.fn(async () => ({ status: 404, data: {} }));
    const deps = { ...unhealthyDeps(), clientFactory: vi.fn(() => ({ post })) as unknown as StatusDeps["clientFactory"] };
    const program = new Command();
    program.addCommand(restoreCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "snap-1", "--rig", "rig-1"]));
    expect(deps.clientFactory).toHaveBeenCalledWith("http://127.0.0.1:7433");
    expect(post).toHaveBeenCalledTimes(1);
    expect(logs.join("\n")).not.toMatch(/did not respond/i);
  });

  // Test 10: snapshot uses stored port from daemon.json
  it("snapshot: uses stored custom port from daemon.json", async () => {
    const usedUrls: string[] = [];
    const deps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => {
          if (p === STATE_FILE) return JSON.stringify(runningState(port));
          return null;
        }),
        fetch: vi.fn(async () => ({ ok: true })),
      }),
      clientFactory: (baseUrl) => {
        usedUrls.push(baseUrl);
        return new DaemonClient(baseUrl);
      },
    };

    const program = new Command();
    program.addCommand(snapshotCommand(deps));
    await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "rig-1"]));

    expect(usedUrls[0]).toBe(`http://127.0.0.1:${port}`);
  });

  // Test 11: createProgram: both snapshot AND restore mounted
  it("createProgram mounts both snapshot and restore commands", async () => {
    const deps = stoppedDeps();
    const program = createProgram({ snapshotDeps: deps, restoreDeps: deps });

    // Prove snapshot is mounted
    const snapLogs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "x"]));
    expect(snapLogs.join("\n")).toMatch(/not running/i);

    // Prove restore is mounted (re-create program since Commander consumes parseAsync)
    const program2 = createProgram({ snapshotDeps: deps, restoreDeps: deps });
    const restoreLogs = await captureLogs(() => program2.parseAsync(["node", "rig", "restore", "snap-1", "--rig", "x"]));
    expect(restoreLogs.join("\n")).toMatch(/not running/i);
  });

  // Test 12: snapshot 500 -> generic error
  it("snapshot: 500 -> generic error message", async () => {
    const program = new Command();
    program.addCommand(snapshotCommand(runningDeps(port)));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "snapshot", "broken"]));
    expect(logs.join("\n")).toMatch(/failed|error/i);
  });

  // Test 13: restore with daemon stopped -> no HTTP (symmetric with test 8)
  it("restore: daemon stopped -> 'not running', no HTTP", async () => {
    const deps = stoppedDeps();
    const program = new Command();
    program.addCommand(restoreCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "restore", "snap-1", "--rig", "rig-1"]));
    expect(logs.join("\n")).toMatch(/not running/i);
    expect(deps.clientFactory).not.toHaveBeenCalled();
  });
});
