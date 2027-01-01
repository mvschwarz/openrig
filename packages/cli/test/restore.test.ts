import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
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

function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; errLogs: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const logs: string[] = [];
    const errLogs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origWarn = console.warn;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => errLogs.push(args.join(" "));
    console.warn = (...args: unknown[]) => logs.push(args.join(" "));
    try { await fn(); } finally { console.log = origLog; console.error = origErr; console.warn = origWarn; }
    const exitCode = process.exitCode;
    process.exitCode = origExitCode;
    resolve({ logs, errLogs, exitCode });
  });
}

function runningDeps(port: number): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-28T00:00:00Z" } as DaemonState);
        return null;
      }),
      fetch: vi.fn(async () => ({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

describe("Restore CLI (L3)", () => {
  let server: http.Server;
  let port: number;
  let lastRoutePath: string | null = null;
  let routeResponse: { status: number; body: unknown } = { status: 202, body: { ok: true, attemptId: 42, status: "started", rigId: "rig-1" } };

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      lastRoutePath = req.url ?? null;
      if (req.url?.startsWith("/api/rigs/") && req.url?.includes("/restore/") && (req.method === "POST" || req.method === "GET")) {
        res.writeHead(routeResponse.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(routeResponse.body));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(restoreCommand(runningDeps(port)));
    return prog;
  }

  // L3 closeout checklist: CLI prints attempt id from the route's 202 response.
  it("prints 'Restore attempt id: <id>' on stdout (L3 success path)", async () => {
    routeResponse = { status: 202, body: { ok: true, attemptId: 42, status: "started", rigId: "rig-1" } };

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "restore", "snap-abc", "--rig", "rig-1"]);
    });

    const out = logs.join("\n");
    expect(out).toContain("Restore attempt id: 42");
    expect(out).toContain("Status: started");
    expect(out).toContain("rig restore status 42 --rig rig-1");
    expect(exitCode).toBeUndefined(); // 0
  });

  // L3 closeout checklist: SIGINT message must NOT reference non-existent commands
  // (e.g., a hypothetical `rig events`). It should point at existing surfaces only.
  it("CLI's SIGINT/SIGTERM honest message references only existing surfaces", async () => {
    // Reach into the source to verify the message constant doesn't reference
    // non-existent `rig events`. Inspect the compiled CLI behavior by reading
    // restore.ts directly is heavy; the simpler check is that the bundled
    // command file includes the existing-surface guidance. Use require on the
    // compiled module's signal handler text via a lightweight regex.
    const fs = await import("node:fs");
    const path = await import("node:path");
    const here = path.dirname(fileURLToPath(import.meta.url));
    const restoreSrc = fs.readFileSync(path.resolve(here, "../src/commands/restore.ts"), "utf-8");

    // Must include the honest interrupt message mentioning daemon-side work
    expect(restoreSrc).toMatch(/daemon-side restore may continue/i);
    // Must reference existing surfaces (rig ps --nodes or rig restore-check)
    expect(restoreSrc).toMatch(/rig ps --nodes|rig restore-check/);
    // Must NOT reference a fake `rig events` command (Decision 1 amendment)
    expect(restoreSrc).not.toMatch(/\brig events\b/);
  });

  it("404 from server prints not-found error and exits 1", async () => {
    routeResponse = { status: 404, body: { error: "Snapshot not found" } };

    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "restore", "missing", "--rig", "rig-1"]);
    });

    expect(errLogs.join("\n")).toMatch(/not found/i);
    expect(exitCode).toBe(1);
  });

  it.each([false, true])("all-drained status retains its verdict and JSON=%s, with one agent explanation", async json => {
    const keptDown = [{ nodeId: "n-agent", logicalId: "worker-s1", reason: "drained pool agent, not started" }];
    const warning = "Restore: nothing to launch: worker-s1 is a drained seat pool agent, kept down until the pool brings it back.";
    routeResponse = { status: 200, body: { ok: true, attemptId: 42, intendedRoster: [{ logicalId: "worker-s1" }],
      originalResult: { rigResult: "fully_restored", nodes: [], keptDown, warnings: [warning] },
      currentIntendedSetVerdict: "fully_restored", unresolvedIntendedSeats: [] } };
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "restore", "status", "42", "--rig", "rig-1", ...(json ? ["--json"] : [])]));
    expect(exitCode).toBeUndefined();
    if (json) expect(JSON.parse(logs.join("\n")).originalResult.keptDown).toEqual(keptDown);
    else {
      expect(logs.join("\n").match(/worker-s1/g)).toHaveLength(1);
      expect(logs.join("\n")).toContain("unresolved: 0");
    }
  });

  // A seat left in place reads as its own outcome in restore status, never as failed or unresolved.
  it.each([false, true])("status names a seat left in place as left in place, not failed (JSON=%s)", async json => {
    const leftInPlace = [{ nodeId: "n1", logicalId: "lead", sessionName: "lead@fixture", reason: "its session is live, so restore left it as it is" }];
    routeResponse = { status: 200, body: { ok: true, attemptId: 43, intendedRoster: [{ logicalId: "lead" }, { logicalId: "worker" }],
      originalResult: { rigResult: "fully_restored", nodes: [{ logicalId: "worker", status: "resumed" }], leftInPlace, warnings: [] },
      leftInPlace, currentIntendedSetVerdict: "fully_restored", unresolvedIntendedSeats: [] } };
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "restore", "status", "43", "--rig", "rig-1", ...(json ? ["--json"] : [])]));
    expect(exitCode).toBeUndefined();
    if (json) expect(JSON.parse(logs.join("\n")).leftInPlace).toEqual(leftInPlace);
    else {
      const out = logs.join("\n");
      expect(out).toContain("  lead: left in place — its session is live, so restore left it as it is (lead@fixture)");
      expect(out).toContain("left in place: 1; unresolved: 0");
      expect(out).not.toMatch(/lead: failed/);
    }
  });

  // A seat left down without a start reads as not started, with why, and counts as unresolved, never as failed.
  it.each([
    ["ended", "not started — its session ended while the restore was starting; restore the rig again to bring it back"],
    ["probe_failed", "not started — its liveness couldn't be checked; check it with rig ps, then restore the rig again"],
    ["guard_refused", "not started — its liveness couldn't be checked and its delivery guard wouldn't let restore write to it; check it with rig ps, then restore the rig again"],
  ] as const)("status names a seat not started (%s) with why, as unresolved, not failed", async (reason, words) => {
    const notStarted = [{ nodeId: "n1", logicalId: "lead", reason }];
    routeResponse = { status: 200, body: { ok: true, attemptId: 44, intendedRoster: [{ logicalId: "lead" }, { logicalId: "worker" }],
      originalResult: { rigResult: "partially_restored", nodes: [{ logicalId: "worker", status: "resumed" }], notStarted, warnings: [] },
      notStarted, currentIntendedSetVerdict: "partially_restored", unresolvedIntendedSeats: [] } };
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "restore", "status", "44", "--rig", "rig-1"]));
    expect(exitCode).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain(`  lead: ${words}`);
    expect(out).toContain("unresolved: 1");
    expect(out).not.toMatch(/lead: failed/);
  });

  it("#729: restore status renders the original and current intended-set verdicts", async () => {
    routeResponse = {
      status: 200,
      body: {
        ok: true,
        attemptId: 42,
        snapshotSelection: { snapshotId: "manual-1", kind: "manual", mode: "explicit", ageMs: 1, rationale: "operator selected exact snapshot" },
        originalResult: { rigResult: "partially_restored", warnings: ["Startup submission unverified in lead@fixture: capture unavailable"] },
        currentIntendedSetVerdict: "fully_restored",
        intendedRoster: [{ nodeId: "n1", logicalId: "lead" }],
        excludedNodes: [{ nodeId: "old", logicalId: "historical" }],
        unresolvedIntendedSeats: [],
      },
    };

    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "restore", "status", "42", "--rig", "rig-1"]);
    });

    expect(lastRoutePath).toBe("/api/rigs/rig-1/restore/status/42");
    expect(logs.join("\n")).toContain("Original verdict: partially_restored");
    expect(logs.join("\n")).toContain("Original attempt warning: Startup submission unverified in lead@fixture: capture unavailable");
    expect(logs.join("\n")).toContain("Current intended-set verdict: fully_restored");
    expect(exitCode).toBeUndefined();
  });

  it("#729: legacy completed restore prints original warnings without failing", async () => {
    routeResponse = { status: 200, body: { rigResult: "fully_restored", nodes: [], warnings: ["Startup prompt still staged in lead@fixture; press Enter in that pane."] } };
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "restore", "snap", "--rig", "rig-1"]));
    expect(logs.join("\n")).toContain("Original attempt warning: Startup prompt still staged");
    expect(exitCode).toBeUndefined();
  });

  it("#729: status JSON keeps the original warning as one structured result", async () => {
    routeResponse = { status: 200, body: { ok: true, originalResult: { warnings: ["unverified startup"] } } };
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "restore", "status", "42", "--rig", "rig-1", "--json"]));
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!).originalResult.warnings).toEqual(["unverified startup"]);
    expect(exitCode).toBeUndefined();
  });

  it("409 pre_restore_validation_failed prints blockers and exits 1", async () => {
    routeResponse = {
      status: 409,
      body: {
        code: "pre_restore_validation_failed",
        rigResult: "not_attempted",
        blockers: [
          { code: "required_startup_file_missing", severity: "critical", logicalId: "worker", path: "/tmp/missing.md", message: "missing", remediation: "restore the file" },
        ],
        remediation: ["restore the file"],
      },
    };

    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "restore", "snap-blocked", "--rig", "rig-1"]);
    });

    const errOut = errLogs.join("\n");
    expect(errOut).toMatch(/Restore blocked/i);
    expect(errOut).toMatch(/required_startup_file_missing|restore the file|missing\.md/);
    expect(exitCode).toBe(1);
  });
});
