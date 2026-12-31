import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import path from "node:path";
import { createProgram } from "../src/index.js";
import http from "node:http";
import { Command } from "commander";
import { statusCommand, type StatusDeps } from "../src/commands/status.js";
import { DaemonClient } from "../src/client.js";
import { DAEMON_RESTART_HINT } from "../src/daemon-restart-hint.js";
import { CLI_VERSION } from "../src/version.js";
import {
  STATE_FILE,
  type LifecycleDeps,
  type DaemonState,
} from "../src/daemon-lifecycle.js";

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
    try {
      await fn();
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    resolve(logs);
  });
}

// Echo server for daemon API
function createDaemonServer(
  summaryData: unknown[],
  cmuxStatus: unknown,
  kernelStatus?: { code: number; body: unknown },
  more: Record<string, unknown> = {},
) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");

    if (url.pathname in more) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(more[url.pathname]));
      return;
    }

    if (url.pathname === "/api/rigs/summary") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(summaryData));
      return;
    }
    if (url.pathname === "/api/adapters/cmux/status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(cmuxStatus));
      return;
    }
    if (url.pathname === "/api/kernel/status") {
      const k = kernelStatus ?? { code: 200, body: { kernel_state: "ready" } };
      res.writeHead(k.code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(k.body));
      return;
    }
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
    port: 0,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    listen: () => new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve(port);
      });
    }),
  };
}

function runningState(port: number): DaemonState {
  return { pid: 123, port, db: "test.sqlite", startedAt: "2026-03-24T00:00:00Z" };
}

describe("rig status", () => {
  // Test 1: Running daemon with rigs -> formatted summary
  describe("with running daemon and rigs", () => {
    let srv: ReturnType<typeof createDaemonServer>;
    let port: number;

    beforeAll(async () => {
      srv = createDaemonServer(
        [
          { id: "r1", name: "alpha", nodeCount: 3, latestSnapshotAt: "2026-03-24 01:00:00", latestSnapshotId: "snap-1" },
          { id: "r2", name: "beta", nodeCount: 1, latestSnapshotAt: null, latestSnapshotId: null },
        ],
        { available: true },
      );
      port = await srv.listen();
    });
    afterAll(async () => { await srv.close(); });

    it("formats rig summary with node counts and snapshot info", async () => {
      const deps: StatusDeps = {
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

      const program = new Command();
      program.addCommand(statusCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));
      const output = logs.join("\n");

      expect(output).toContain("alpha");
      expect(output).toContain("3");
      expect(output).toContain("beta");
      expect(output).toContain("1");
      // Must include snapshot age info
      expect(output).toMatch(/snapshot:/i);
    });
  });

  // Snapshot times come from SQLite datetime('now'): UTC with no zone marker. The age must not shift by the host's offset.
  describe.each(["UTC", "Asia/Kolkata", "America/Los_Angeles"])("snapshot age under TZ=%s", (timezone) => {
    let srv: ReturnType<typeof createDaemonServer>;
    let port: number;
    let previousTimezone: string | undefined;

    beforeAll(async () => {
      previousTimezone = process.env.TZ;
      process.env.TZ = timezone;
      srv = createDaemonServer(
        [{ id: "r1", name: "alpha", nodeCount: 1, latestSnapshotAt: "2026-03-24 01:00:00", latestSnapshotId: "snap-1" }],
        { available: true },
      );
      port = await srv.listen();
    });
    afterAll(async () => {
      vi.useRealTimers();
      await srv.close();
      if (previousTimezone === undefined) delete process.env.TZ; else process.env.TZ = previousTimezone;
    });

    it("reports a snapshot taken two minutes ago as 2m ago", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-03-24T01:02:00Z"));
      const deps: StatusDeps = {
        lifecycleDeps: mockLifecycleDeps({
          exists: vi.fn((p: string) => p === STATE_FILE),
          readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(port)) : null)),
          fetch: vi.fn(async () => ({ ok: true })),
        }),
        clientFactory: (baseUrl) => new DaemonClient(baseUrl),
      };

      const program = new Command();
      program.addCommand(statusCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));

      expect(logs.join("\n")).toContain("alpha  1 node(s)  snapshot: 2m ago");
    });
  });

  // OPR.0.3.3.04.2 (AC-2): state clarity - daemon port, kernel readiness
  // (distinct from daemon health), effective workspace root (default vs override).
  describe("AC-2 state clarity (OPR.0.3.3.04.2)", () => {
    let srv: ReturnType<typeof createDaemonServer>;
    let port: number;
    beforeAll(async () => {
      srv = createDaemonServer([], { available: false }, { code: 200, body: { kernel_state: "ready" } });
      port = await srv.listen();
    });
    afterAll(async () => { await srv.close(); });

    function statusDeps(): StatusDeps {
      return {
        lifecycleDeps: mockLifecycleDeps({
          exists: vi.fn((p: string) => p === STATE_FILE),
          readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(port)) : null)),
          fetch: vi.fn(async () => ({ ok: true })),
        }),
        clientFactory: (baseUrl) => new DaemonClient(baseUrl),
      };
    }

    it("surfaces daemon port + kernel readiness (distinct from daemon health) + effective workspace root with its source", async () => {
      const prev = process.env.OPENRIG_WORKSPACE_ROOT;
      delete process.env.OPENRIG_WORKSPACE_ROOT; // not env-overridden in this case
      try {
        const program = new Command();
        program.addCommand(statusCommand(statusDeps()));
        const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));
        const output = logs.join("\n");
        expect(output).toMatch(/Daemon running on port \d+/);
        expect(output).toContain("Kernel: ready");
        expect(output).toContain("distinct from daemon health");
        // the effective root is surfaced WITH whether it's default vs an override
        // (host-independent: a host may legitimately carry a file-level override).
        expect(output).toMatch(/Workspace root: .+ \((default|override via (env|file))\)/);
      } finally {
        if (prev === undefined) delete process.env.OPENRIG_WORKSPACE_ROOT;
        else process.env.OPENRIG_WORKSPACE_ROOT = prev;
      }
    });

    it("shows a recovered boot failure as history under a ready kernel (#1042)", async () => {
      const recovered = createDaemonServer([], { available: false }, {
        code: 200,
        body: {
          kernel_state: "ready",
          last_boot_failure: { state: "bootstrap_failed", detail: "startup gate timed out after 30s", at: "2026-10-08T12:00:00.000Z" },
        },
      });
      const recoveredPort = await recovered.listen();
      try {
        const program = new Command();
        program.addCommand(statusCommand({
          lifecycleDeps: mockLifecycleDeps({
            exists: vi.fn((p: string) => p === STATE_FILE),
            readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(recoveredPort)) : null)),
            fetch: vi.fn(async () => ({ ok: true })),
          }),
          clientFactory: (baseUrl) => new DaemonClient(baseUrl),
        }));
        const output = (await captureLogs(() => program.parseAsync(["node", "rig", "status"]))).join("\n");
        expect(output).toContain("Kernel: ready");
        expect(output).toContain("  Recovered from an earlier boot failure (bootstrap_failed at 2026-10-08T12:00:00.000Z): startup gate timed out after 30s");
      } finally {
        await recovered.close();
      }
    });

    it("a kernel that failed to boot shows the daemon's reason and the restart that boots it again, in text and --json", async () => {
      const reason = "all node launches/startups failed — advisor.lead: tmux session \"advisor-lead@kernel\" already exists on this daemon's tmux server, started by another OpenRig home (/home/me/.openrig-a).";
      const failed = createDaemonServer([], { available: false },
        { code: 200, body: { kernel_state: "bootstrap_failed", detail: reason, agents: [] } }, { "/api/ps": [] });
      const failedPort = await failed.listen();
      try {
        const deps = (): StatusDeps => ({
          lifecycleDeps: mockLifecycleDeps({
            exists: vi.fn((p: string) => p === STATE_FILE),
            readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(failedPort)) : null)),
            fetch: vi.fn(async () => ({ ok: true })),
          }),
          clientFactory: (baseUrl) => new DaemonClient(baseUrl),
        });
        const run = async (args: string[]) => {
          const program = new Command();
          program.addCommand(statusCommand(deps()));
          return (await captureLogs(() => program.parseAsync(["node", "rig", "status", ...args]))).join("\n");
        };
        const output = await run([]);
        expect(output).toContain(`Kernel: bootstrap_failed (boots on daemon-start; distinct from daemon health)\n  ${reason}`);
        // The kernel boots when the daemon starts: with no kernel rig left, `rig up` isn't the way back.
        expect(output).toContain(`Next: deal with the kernel's reason above, then restart the daemon to boot the kernel again: ${DAEMON_RESTART_HINT}.`);
        expect(output).not.toContain("Next: launch a rig");
        expect(JSON.parse(await run(["--json"])).kernel).toMatchObject({ state: "bootstrap_failed", detail: reason });
      } finally {
        await failed.close();
      }
    });

    // A degraded kernel hasn't had a seat ready in time, but its boot may still be running and finish: a restart would cut it off.
    it("a degraded kernel shows the daemon's reason, but not the restart that a failed boot gets", async () => {
      const reason = "advisor.lead: still starting";
      const late = createDaemonServer([], { available: false },
        { code: 200, body: { kernel_state: "degraded", detail: reason, agents: [] } }, { "/api/ps": [] });
      const latePort = await late.listen();
      try {
        const program = new Command();
        program.addCommand(statusCommand({
          lifecycleDeps: mockLifecycleDeps({
            exists: vi.fn((p: string) => p === STATE_FILE),
            readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(latePort)) : null)),
            fetch: vi.fn(async () => ({ ok: true })),
          }),
          clientFactory: (baseUrl) => new DaemonClient(baseUrl),
        }));
        const output = (await captureLogs(() => program.parseAsync(["node", "rig", "status"]))).join("\n");
        expect(output).toContain(`Kernel: degraded (boots on daemon-start; distinct from daemon health)\n  ${reason}`);
        expect(output).not.toContain("restart the daemon");
        expect(output).toContain("Next: launch a rig with `rig up <rig-spec>`.");
      } finally {
        await late.close();
      }
    });

    // #5275, as rig start applies it: a seat whose Claude sign-in failed has one recovery, the fresh launch in its seat lines, so
    // the kernel's reason doesn't also say to continue that seat.
    it("a failed kernel's reason drops the advice to continue a seat whose Claude sign-in failed, in text and --json", async () => {
      const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
      const reason = "Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context. "
        + "Continuing delivers the whole startup again, the refused turn included.; "
        + "After resolving it in queue-worker@kernel, run: rig seat continue 'queue-worker@kernel'";
      const stripped = "Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context.";
      const agents = [{ session_name: "queue-worker@kernel", runtime: "claude-code", startup_status: "attention_required" }];
      const nodes = [{ canonicalSessionName: "queue-worker@kernel", runtime: "claude-code", needsAttention: true,
        startupStatus: "attention_required", latestError: reason, agentActivity: { state: "unknown", reason: "provider_auth_error",
          evidenceSource: "runtime_hook", sampledAt: "2026-12-22T19:00:00Z", evidence: null, rawEvent: "StopFailure",
          rawSubtype: "authentication_failed", stale: false } }];
      const serve = (body: Record<string, unknown>) => createDaemonServer(
        [{ id: "k1", name: "kernel", nodeCount: 1, latestSnapshotAt: null, latestSnapshotId: null }], { available: false },
        { code: 200, body: { kernel_state: "bootstrap_failed", detail: reason, agents, ...body } },
        { "/api/ps": [{ rigId: "k1", rigName: "kernel" }], "/api/rigs/k1/nodes": nodes });
      const run = async (srvPort: number, args: string[]) => {
        const program = new Command();
        program.addCommand(statusCommand({
          lifecycleDeps: mockLifecycleDeps({
            exists: vi.fn((p: string) => p === STATE_FILE),
            readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(srvPort)) : null)),
            fetch: vi.fn(async () => ({ ok: true })),
          }),
          clientFactory: (baseUrl) => new DaemonClient(baseUrl),
        }));
        return (await captureLogs(() => program.parseAsync(["node", "rig", "status", ...args]))).join("\n");
      };
      const unconfirmed = serve({ sign_in_unconfirmed: note });
      const unconfirmedPort = await unconfirmed.listen();
      try {
        const output = await run(unconfirmedPort, []);
        expect(output).toContain(`\n  ${stripped}\n`);
        expect(output).not.toContain("rig seat continue 'queue-worker@kernel'");
        expect(output).toContain('    rig seat launch queue-worker@kernel --fresh --stop --reason "Claude sign-in"');
        expect(JSON.parse(await run(unconfirmedPort, ["--json"])).kernel).toMatchObject({ state: "bootstrap_failed", detail: stripped });
      } finally {
        await unconfirmed.close();
      }
      // A kernel whose sign-in was confirmed keeps its reason as recorded.
      const confirmed = serve({});
      const confirmedPort = await confirmed.listen();
      try {
        expect(await run(confirmedPort, [])).toContain(`\n  ${reason}\n`);
        expect(JSON.parse(await run(confirmedPort, ["--json"])).kernel).toMatchObject({ detail: reason });
      } finally {
        await confirmed.close();
      }
    });

    it("says, under the kernel, why this home chose a tmux server of its own and how to undo it, in text and --json", async () => {
      const note = "This home runs its seats on a tmux server of its own (/tmp/tmux-1000/openrig-x), chosen by itself at its first kernel boot "
        + "(2026-12-24T00:00:00.000Z): … To undo it, run rig config set terminal.tmux_server inherit; it applies at a daemon restart once "
        + "this home's seats are stopped.";
      const own = createDaemonServer([{ id: "k1", name: "kernel", nodeCount: 4, latestSnapshotAt: null, latestSnapshotId: null }], { available: false },
        { code: 200, body: { kernel_state: "ready", tmux_server_note: note } });
      const ownPort = await own.listen();
      try {
        const run = async (args: string[]) => {
          const program = new Command();
          program.addCommand(statusCommand({
            lifecycleDeps: mockLifecycleDeps({
              exists: vi.fn((p: string) => p === STATE_FILE),
              readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(ownPort)) : null)),
              fetch: vi.fn(async () => ({ ok: true })),
            }),
            clientFactory: (baseUrl) => new DaemonClient(baseUrl),
          }));
          return (await captureLogs(() => program.parseAsync(["node", "rig", "status", ...args]))).join("\n");
        };
        expect(await run([])).toContain(`Kernel: ready (boots on daemon-start; distinct from daemon health)\n  ${note}`);
        expect(JSON.parse(await run(["--json"])).kernel).toMatchObject({ state: "ready", tmuxServerNote: note });
      } finally {
        await own.close();
      }
    });

    it("names a kernel seat that needs attention, and why, under a partial_ready kernel (D#52)", async () => {
      const held = createDaemonServer([], { available: false }, {
        code: 200,
        body: { kernel_state: "partial_ready", agents: [
          { session_name: "advisor-lead@kernel", runtime: "claude-code", startup_status: "attention_required" },
          { session_name: "operator-agent@kernel", runtime: "claude-code", startup_status: "ready" },
        ] },
      }, {
        "/api/ps": [{ rigId: "k1", rigName: "kernel" }],
        "/api/rigs/k1/nodes": [
          { canonicalSessionName: "advisor-lead@kernel", needsAttention: true, startupStatus: "attention_required",
            latestError: "Startup requires attention: Login expired · Please run /login" },
          { canonicalSessionName: "operator-agent@kernel", needsAttention: false, startupStatus: "ready", latestError: null },
        ],
      });
      const heldPort = await held.listen();
      try {
        const deps = () => ({
          lifecycleDeps: mockLifecycleDeps({
            exists: vi.fn((p: string) => p === STATE_FILE),
            readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(heldPort)) : null)),
            fetch: vi.fn(async () => ({ ok: true })),
          }),
          clientFactory: (baseUrl: string) => new DaemonClient(baseUrl),
        });
        const human = new Command();
        human.addCommand(statusCommand(deps()));
        const output = (await captureLogs(() => human.parseAsync(["node", "rig", "status"]))).join("\n");
        expect(output).toContain("Kernel: partial_ready");
        expect(output).toContain("  advisor-lead@kernel needs attention: Startup requires attention: Login expired · Please run /login. Look at it with: rig capture advisor-lead@kernel");
        expect(output).not.toContain("operator-agent@kernel needs attention");
        const json = new Command();
        json.addCommand(statusCommand(deps()));
        const parsed = JSON.parse((await captureLogs(() => json.parseAsync(["node", "rig", "status", "--json"]))).join("\n"));
        expect(parsed.kernel.attention).toEqual({ unknown: [], attention: [
          { seat: "advisor-lead@kernel", reason: "Startup requires attention: Login expired · Please run /login", waitingOnPerson: false }] });
      } finally {
        await held.close();
      }
    });

    // #5275: every agent stored ready, no Claude seat signed in. Two failed a turn on their sign-in; the Advisor's
    // startup prompt never submitted, so nothing flagged it, and the person's agent read it as normal idle.
    it("#5275: a kernel started with Claude's sign-in unconfirmed reads as started, lists each Claude seat's sign-in, and says so in --json", async () => {
      const note = "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.";
      // Each signed-out seat also carries the startup's recorded error, which says to continue it; the sign-in failure replaces it.
      const signedOut = (seat: string) => ({ canonicalSessionName: seat, runtime: "claude-code", needsAttention: true, startupStatus: "attention_required",
        latestError: `Startup requires attention: Not logged in · Please run /login. The startup context is still owed.; After resolving it in ${seat}, run: rig seat continue '${seat}'`,
        agentActivity: { state: "unknown", reason: "provider_auth_error", evidenceSource: "runtime_hook", sampledAt: "2026-12-22T19:00:00Z", evidence: null,
          rawEvent: "StopFailure", rawSubtype: "authentication_failed", stale: false } });
      const finished = (seat: string) => ({ canonicalSessionName: seat, runtime: "claude-code", needsAttention: false, startupStatus: "ready", latestError: null,
        agentActivity: { state: "idle", reason: "turn_complete", evidenceSource: "runtime_hook", sampledAt: "2026-12-22T19:00:00Z", evidence: null, rawEvent: "Stop", stale: false } });
      const agents = [
        { session_name: "advisor-lead@kernel", runtime: "claude-code", startup_status: "ready" },
        { session_name: "operator-agent@kernel", runtime: "claude-code", startup_status: "ready" },
        { session_name: "operator-human@kernel", runtime: "terminal", startup_status: "ready" },
        { session_name: "queue-worker@kernel", runtime: "claude-code", startup_status: "ready" },
      ];
      const serve = (nodes: unknown[]) => createDaemonServer([], { available: false },
        { code: 200, body: { kernel_state: "ready", sign_in_unconfirmed: note, agents } },
        { "/api/ps": [{ rigId: "k1", rigName: "kernel" }], "/api/rigs/k1/nodes": nodes });
      const run = async (srvPort: number, args: string[]) => {
        const program = new Command();
        program.addCommand(statusCommand({
          lifecycleDeps: mockLifecycleDeps({
            exists: vi.fn((p: string) => p === STATE_FILE),
            readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(srvPort)) : null)),
            fetch: vi.fn(async () => ({ ok: true })),
          }),
          clientFactory: (baseUrl: string) => new DaemonClient(baseUrl),
        }));
        return (await captureLogs(() => program.parseAsync(["node", "rig", "status", ...args]))).join("\n");
      };
      const c5 = serve([
        { canonicalSessionName: "advisor-lead@kernel", runtime: "claude-code", needsAttention: false, startupStatus: "ready", latestError: null },
        signedOut("operator-agent@kernel"),
        { canonicalSessionName: "operator-human@kernel", runtime: "terminal", needsAttention: false, startupStatus: "ready", latestError: null },
        signedOut("queue-worker@kernel"),
      ]);
      const c5Port = await c5.listen();
      try {
        const output = await run(c5Port, []);
        expect(output).toContain("Kernel: started, Claude sign-in unconfirmed (kernel_state=ready; boots on daemon-start; distinct from daemon health)");
        expect(output).not.toContain("Kernel: ready (");
        expect(output).toContain(`  ${note}`);
        expect(output).toContain("  operator-agent@kernel needs attention: provider_auth_error (authentication_failed). Look at it with: rig capture operator-agent@kernel");
        expect(output).toContain("  queue-worker@kernel needs attention: provider_auth_error (authentication_failed). Look at it with: rig capture queue-worker@kernel");
        expect(output).toContain("  advisor-lead@kernel: Claude sign-in not confirmed. It hasn't finished a turn and has no sign-in failure recorded, so OpenRig can't tell whether it can work. Look at it with: rig capture advisor-lead@kernel");
        expect(output).not.toContain("operator-human@kernel");
        const parsed = JSON.parse(await run(c5Port, ["--json"]));
        expect(parsed.kernel).toMatchObject({ state: "ready", claudeSignIn: "unconfirmed", signInUnconfirmed: note });
        expect(parsed.kernel.attention.signIn).toEqual({ note, seats: ["advisor-lead@kernel", "operator-agent@kernel", "queue-worker@kernel"],
          confirmed: [], unconfirmed: ["advisor-lead@kernel"], signedOut: ["operator-agent@kernel", "queue-worker@kernel"] });
        expect(parsed.kernel.attention.attention.map((a: { seat: string }) => a.seat)).toEqual(["operator-agent@kernel", "queue-worker@kernel"]);
        // Only the fresh launch, in the text and the JSON: never the startup's continue advice for a seat whose sign-in failed.
        expect(parsed.kernel.attention.attention.map((a: { reason: string }) => a.reason))
          .toEqual(["provider_auth_error (authentication_failed)", "provider_auth_error (authentication_failed)"]);
        expect(output).not.toContain("run: rig seat continue");
        expect(output).toContain('    rig seat launch operator-agent@kernel --fresh --stop --reason "Claude sign-in"');
        expect(output).toContain('    rig seat launch queue-worker@kernel --fresh --stop --reason "Claude sign-in"');
      } finally {
        await c5.close();
      }
      // A boot that failed (bootstrap_failed) with the same note keeps its own state, never "started",
      // as rig daemon start says "failed to start". The note and the seat lines still show.
      const failedBoot = createDaemonServer([], { available: false },
        { code: 200, body: { kernel_state: "bootstrap_failed", sign_in_unconfirmed: note, agents } },
        { "/api/ps": [{ rigId: "k1", rigName: "kernel" }], "/api/rigs/k1/nodes": [signedOut("operator-agent@kernel")] });
      const failedPort = await failedBoot.listen();
      try {
        const output = await run(failedPort, []);
        expect(output).toContain("Kernel: bootstrap_failed (boots on daemon-start; distinct from daemon health)");
        expect(output).not.toContain("Kernel: started");
        expect(output).toContain(`  ${note}`);
        expect(output).toContain("  operator-agent@kernel needs attention: provider_auth_error (authentication_failed). Look at it with: rig capture operator-agent@kernel");
      } finally {
        await failedBoot.close();
      }
      // The same note, and every Claude seat has since finished a turn: ready, with what showed it.
      const c2 = serve([finished("advisor-lead@kernel"), finished("operator-agent@kernel"), finished("queue-worker@kernel")]);
      const c2Port = await c2.listen();
      try {
        const output = await run(c2Port, []);
        expect(output).toContain("Kernel: ready (boots on daemon-start; distinct from daemon health)");
        expect(output).not.toContain(note);
        expect(output).toContain("  operator-agent@kernel finished a turn, so its Claude sign-in works.");
        expect(JSON.parse(await run(c2Port, ["--json"])).kernel.claudeSignIn).toBe("confirmed");
      } finally {
        await c2.close();
      }
    });

    it("marks the workspace root as an override when OPENRIG_WORKSPACE_ROOT is set", async () => {
      const prev = process.env.OPENRIG_WORKSPACE_ROOT;
      process.env.OPENRIG_WORKSPACE_ROOT = process.cwd(); // a real existing dir
      try {
        const program = new Command();
        program.addCommand(statusCommand(statusDeps()));
        const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));
        const output = logs.join("\n");
        expect(output).toContain(`Workspace root: ${process.cwd()} (override via env)`);
      } finally {
        if (prev === undefined) delete process.env.OPENRIG_WORKSPACE_ROOT;
        else process.env.OPENRIG_WORKSPACE_ROOT = prev;
      }
    });
  });

  // Test 2: Running daemon with no rigs -> 'No rigs'
  describe("with running daemon and no rigs", () => {
    let srv: ReturnType<typeof createDaemonServer>;
    let port: number;

    beforeAll(async () => {
      srv = createDaemonServer([], { available: false });
      port = await srv.listen();
    });
    afterAll(async () => { await srv.close(); });

    it("shows 'No rigs' message", async () => {
      const deps: StatusDeps = {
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

      const program = new Command();
      program.addCommand(statusCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));

      expect(logs.join("\n")).toMatch(/no rigs/i);
    });
  });

  // Test 3: Daemon stopped (no daemon.json) -> 'Daemon not running', no HTTP
  it("stopped daemon -> 'Daemon not running', no HTTP calls", async () => {
    const fetchFn = vi.fn(async () => { throw new Error("refused"); });
    const clientFactory = vi.fn();
    const deps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn(() => false),
        fetch: fetchFn,
      }),
      clientFactory: clientFactory as unknown as StatusDeps["clientFactory"],
    };

    const program = new Command();
    program.addCommand(statusCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));

    expect(logs.join("\n")).toMatch(/not running/i);
    expect(clientFactory).not.toHaveBeenCalled();
  });

  // Test 4: Daemon stale (pid dead) -> 'Daemon not running', no HTTP
  it("stale daemon -> 'Daemon not running', no HTTP calls", async () => {
    const clientFactory = vi.fn();
    const deps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => {
          if (p === STATE_FILE) return JSON.stringify(runningState(7433));
          return null;
        }),
        isProcessAlive: vi.fn(() => false), // pid dead -> stale
      }),
      clientFactory: clientFactory as unknown as StatusDeps["clientFactory"],
    };

    const program = new Command();
    program.addCommand(statusCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));

    expect(logs.join("\n")).toMatch(/not running/i);
    expect(clientFactory).not.toHaveBeenCalled();
  });

  // Test 4b: Daemon unverified -> epistemic-matched fact, no HTTP calls or undefined port
  it("unverified daemon -> did not respond message, no HTTP calls or undefined port", async () => {
    const clientFactory = vi.fn();
    const deps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn(() => false),
        fetch: vi.fn(async () => { throw new Error("timeout"); }), // non-refusal error -> unverified
      }),
      clientFactory: clientFactory as unknown as StatusDeps["clientFactory"],
    };

    const program = new Command();
    program.addCommand(statusCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));
    const output = logs.join("\n");

    expect(output).toMatch(/did not respond/i);
    expect(output).not.toContain("undefined");
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it("unverified daemon with sibling hint -> renders note with sibling home", async () => {
    const clientFactory = vi.fn();
    const resolvedHome = path.join("/fake", "home", ".openrig");
    const siblingHome = path.join("/fake", "home", ".openrig-vm");
    const siblingDaemon = path.join(siblingHome, "daemon.json");
    const parentDir = path.join("/fake", "home");

    const deps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps({
        homeDir: resolvedHome,
        listDir: vi.fn((p: string) => (p === parentDir ? [".openrig", ".openrig-vm"] : [])),
        exists: vi.fn((p: string) => p === siblingDaemon),
        readFile: vi.fn((p: string) => {
          if (p === siblingDaemon) {
            return JSON.stringify({ pid: 1234, port: 7433 });
          }
          return null;
        }),
        isProcessAlive: vi.fn((pid: number) => pid === 1234),
        fetch: vi.fn(async () => { throw new Error("timeout"); }),
      }),
      clientFactory: clientFactory as unknown as StatusDeps["clientFactory"],
    };

    const program = new Command();
    program.addCommand(statusCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));
    const output = logs.join("\n");

    expect(output).toMatch(/did not respond/i);
    expect(output).toContain(`note: OPENRIG_HOME may be wrong — resolved ${resolvedHome}, live sibling ${siblingHome}`);
    expect(output).not.toContain("undefined");
    expect(clientFactory).not.toHaveBeenCalled();
  });

  // Test 5: Output includes cmux status
  describe("cmux status in output", () => {
    let srv: ReturnType<typeof createDaemonServer>;
    let port: number;

    beforeAll(async () => {
      srv = createDaemonServer(
        [{ id: "r1", name: "alpha", nodeCount: 1, latestSnapshotAt: null, latestSnapshotId: null }],
        { available: true },
      );
      port = await srv.listen();
    });
    afterAll(async () => { await srv.close(); });

    it("includes cmux status line", async () => {
      const deps: StatusDeps = {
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

      const program = new Command();
      program.addCommand(statusCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));

      expect(logs.join("\n")).toMatch(/cmux/i);
    });
  });

  // Test 6: Uses stored custom port from daemon.json
  describe("custom port", () => {
    let srv: ReturnType<typeof createDaemonServer>;
    let port: number;

    beforeAll(async () => {
      srv = createDaemonServer([], { available: false });
      port = await srv.listen();
    });
    afterAll(async () => { await srv.close(); });

    it("constructs DaemonClient with stored port, not default", async () => {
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
      program.addCommand(statusCommand(deps));
      await captureLogs(() => program.parseAsync(["node", "rig", "status"]));

      expect(usedUrls[0]).toBe(`http://127.0.0.1:${port}`);
      expect(usedUrls[0]).not.toBe("http://127.0.0.1:7433");
    });
  });

  // Test 7: Running but healthy=false -> degraded message, no summary/cmux HTTP
  it("unhealthy daemon -> degraded message, no DaemonClient calls", async () => {
    const clientFactory = vi.fn();
    const deps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => {
          if (p === STATE_FILE) return JSON.stringify(runningState(7433));
          return null;
        }),
        isProcessAlive: vi.fn(() => true),
        fetch: vi.fn(async () => { throw new Error("connection refused"); }), // healthz fails
      }),
      clientFactory: clientFactory as unknown as StatusDeps["clientFactory"],
    };

    const program = new Command();
    program.addCommand(statusCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));

    expect(logs.join("\n")).toMatch(/unhealthy|healthz failed/i);
    expect(clientFactory).not.toHaveBeenCalled();
  });

  // Test 8: root-level rig status is mounted (uses real createProgram from index.ts)
  it("rig status is wired via createProgram (real index.ts wiring)", async () => {

    const statusDeps: StatusDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn(() => false),
        fetch: vi.fn(async () => { throw new Error("refused"); }),
      }),
      clientFactory: vi.fn() as unknown as StatusDeps["clientFactory"],
    };

    const program = createProgram({ statusDeps });

    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));

    // Should have output (not crash or "unknown command")
    expect(logs.join("\n")).toMatch(/not running/i);
  });

  // Test 9: summary 500 -> error message, does not crash
  describe("summary returns 500", () => {
    let srv: ReturnType<typeof createDaemonServer>;
    let port: number;

    beforeAll(async () => {
      const server = http.createServer((req, res) => {
        const url = new URL(req.url!, "http://localhost");
        if (url.pathname === "/api/rigs/summary") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "internal" }));
          return;
        }
        if (url.pathname === "/healthz") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      srv = {
        server,
        port: 0,
        close: () => new Promise<void>((r) => server.close(() => r())),
        listen: () => new Promise<number>((r) => {
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            r(typeof addr === "object" && addr ? addr.port : 0);
          });
        }),
      };
      port = await srv.listen();
    });
    afterAll(async () => { await srv.close(); });

    it("summary 500 -> error message, no crash", async () => {
      const deps: StatusDeps = {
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

      const program = new Command();
      program.addCommand(statusCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status"]));

      expect(logs.join("\n")).toMatch(/failed.*summary|HTTP 500/i);
    });
  });
});

describe("rig status --json", () => {
  function runningDeps(port: number): StatusDeps {
    return {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(port)) : null)),
        fetch: vi.fn(async () => ({ ok: true })),
      }),
      clientFactory: (baseUrl) => new DaemonClient(baseUrl),
    };
  }

  async function run(deps: StatusDeps, args: string[]): Promise<string> {
    const program = new Command();
    program.addCommand(statusCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "status", ...args]));
    return logs.join("\n");
  }

  describe("with a running daemon", () => {
    const rigs = [
      { id: "r1", name: "alpha", nodeCount: 3, latestSnapshotAt: "2026-03-24 01:00:00", latestSnapshotId: "snap-1" },
      { id: "r2", name: "beta", nodeCount: 1, latestSnapshotAt: null, latestSnapshotId: null },
    ];
    let srv: ReturnType<typeof createDaemonServer>;
    let port: number;
    beforeAll(async () => {
      srv = createDaemonServer(rigs, { available: true }, { code: 200, body: { kernel_state: "ready" } });
      port = await srv.listen();
    });
    afterAll(async () => { await srv.close(); });

    it("prints one JSON object with daemon, kernel, rigs and cmux", async () => {
      const out = await run(runningDeps(port), ["--json"]);
      const parsed = JSON.parse(out);
      expect(parsed.daemon).toEqual({ state: "running", reachable: true, pid: 123, port, healthy: true, bearerChecks: { operator: "unknown", terminal: "unknown" } });
      expect(parsed.rigs).toEqual(rigs);
      expect(parsed.cmux).toEqual({ available: true });
      expect(parsed.kernel).toEqual({ state: "ready", lastBootFailure: null });
    });

    it("gives the bearer checks the daemon's record holds once /healthz names its PID (#4181)", async () => {
      const deps = runningDeps(port);
      const state = { ...runningState(port), bearerChecks: { operator: "configured", terminal: "absent" } };
      deps.lifecycleDeps.readFile = vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null));
      deps.lifecycleDeps.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ pid: 123 }) }));
      const parsed = JSON.parse(await run(deps, ["--json"]));
      expect(parsed.daemon).toEqual({ state: "running", reachable: true, pid: 123, port, healthy: true,
        bearerChecks: { operator: "configured", terminal: "absent" } });
    });

    it("gives an empty operator token as empty, not configured (#4181)", async () => {
      const deps = runningDeps(port);
      const state = { ...runningState(port), bearerChecks: { operator: "empty", terminal: "absent" } };
      deps.lifecycleDeps.readFile = vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null));
      deps.lifecycleDeps.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ pid: 123 }) }));
      const parsed = JSON.parse(await run(deps, ["--json"]));
      expect(parsed.daemon.bearerChecks).toEqual({ operator: "empty", terminal: "absent" });
    });

    it("gives the installed version beside the running daemon's, as rig daemon status does, leaving daemon as it was", async () => {
      const deps = runningDeps(port);
      deps.lifecycleDeps.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ pid: 123, semver: "0.0.1", commit: "0f0e0d0c0b0a", dirty: false }) }));
      const parsed = JSON.parse(await run(deps, ["--json"]));
      expect(parsed.version).toEqual({ installed: CLI_VERSION, daemon: "0.0.1 (0f0e0d0c)", same: false });
      expect(parsed.daemon).toEqual({ state: "running", reachable: true, pid: 123, port, healthy: true, bearerChecks: { operator: "unknown", terminal: "unknown" } });
    });

    it("leaves the text output without --json unchanged", async () => {
      const out = await run(runningDeps(port), []);
      expect(out).toContain(`Daemon running on port ${port}`);
      expect(out).toContain("Kernel: ready (boots on daemon-start; distinct from daemon health)");
      expect(out).toContain("2 rig(s):");
      expect(out).toContain("cmux: available");
      expect(() => JSON.parse(out)).toThrow();
    });
  });

  it("reports a kernel boot failure and an untracked kernel", async () => {
    const failed = createDaemonServer([], { available: false }, {
      code: 200,
      body: { kernel_state: "ready", last_boot_failure: { state: "failed", detail: "boom", at: "2026-03-24T00:00:00Z" } },
    });
    const untracked = createDaemonServer([], { available: false }, { code: 503, body: {} });
    const [p1, p2] = [await failed.listen(), await untracked.listen()];
    try {
      const a = JSON.parse(await run(runningDeps(p1), ["--json"]));
      expect(a.kernel.lastBootFailure).toEqual({ state: "failed", detail: "boom", at: "2026-03-24T00:00:00Z" });
      expect(a.cmux).toEqual({ available: false });
      const b = JSON.parse(await run(runningDeps(p2), ["--json"]));
      expect(b.kernel.state).toBe("not_tracked");
    } finally {
      await failed.close();
      await untracked.close();
    }
  });

  describe("when the daemon is not answering", () => {
    const noLifecycle = { kind: "unknown", lastSeen: null, stoppedAt: null };
    const refused = () => Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7433"), { code: "ECONNREFUSED" });
    const noClient = () => vi.fn() as unknown as StatusDeps["clientFactory"];

    async function parsedJson(deps: StatusDeps) {
      process.exitCode = undefined;
      const parsed = JSON.parse(await run(deps, ["--json"]));
      expect(process.exitCode).toBeUndefined();
      expect(deps.clientFactory).not.toHaveBeenCalled();
      expect(parsed).toMatchObject({ kernel: null, workspaceRoot: null, rigs: null, cmux: null });
      return parsed;
    }

    it("stopped (connection refused): reachable false, exit 0 like the text path", async () => {
      const parsed = await parsedJson({
        lifecycleDeps: mockLifecycleDeps({ exists: vi.fn(() => false), fetch: vi.fn(async () => { throw refused(); }) }),
        clientFactory: noClient(),
      });
      expect(parsed.daemon).toEqual({ state: "stopped", reachable: false, message: "Daemon not running.", lifecycle: noLifecycle });
      // The installed version is known on every path; the daemon's is null (unknown) when it wasn't read.
      expect(parsed.version).toEqual({ installed: CLI_VERSION, daemon: null, same: null });
    });

    it("stale (state file names a dead pid): reachable false", async () => {
      const parsed = await parsedJson({
        lifecycleDeps: mockLifecycleDeps({
          exists: vi.fn((p: string) => p === STATE_FILE),
          readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(7433)) : null)),
          isProcessAlive: vi.fn(() => false),
        }),
        clientFactory: noClient(),
      });
      expect(parsed.daemon).toEqual({ state: "stale", reachable: false, message: "Daemon not running.", lifecycle: noLifecycle });
    });

    it("unverified (probe neither answered nor refused): reachable null, not false", async () => {
      const parsed = await parsedJson({
        lifecycleDeps: mockLifecycleDeps({ exists: vi.fn(() => false), fetch: vi.fn(async () => { throw new Error("timed out"); }) }),
        clientFactory: noClient(),
      });
      expect(parsed.daemon).toEqual({
        state: "unverified",
        reachable: null,
        message: "Daemon did not respond — it may be busy or stopped (state not confirmed).",
        bearerChecks: { operator: "unknown", terminal: "unknown" },
      });
    });

    it("unverified with a live sibling home: reachable null and the sibling hint", async () => {
      const parsed = await parsedJson({
        lifecycleDeps: mockLifecycleDeps({
          homeDir: "/home/x/.openrig",
          exists: vi.fn((p: string) => p === "/home/x/.openrig/HOME-MOVED"),
          readFile: vi.fn((p: string) => (p === "/home/x/.openrig/HOME-MOVED" ? "/home/x/.openrig-new\n" : null)),
          fetch: vi.fn(async () => { throw refused(); }),
        }),
        clientFactory: noClient(),
      });
      expect(parsed.daemon).toEqual({
        state: "unverified",
        reachable: null,
        message: "Daemon did not respond — it may be busy or stopped (state not confirmed).",
        probeErrorCode: "ECONNREFUSED",
        siblingHint: { resolvedHome: "/home/x/.openrig", siblingHome: "/home/x/.openrig-new" },
        bearerChecks: { operator: "unknown", terminal: "unknown" },
      });
    });

    it("running but unhealthy, /healthz answered: reachable true with the daemon's evidence", async () => {
      const eventLoop = { lagMeanMs: 900, lagP99Ms: 2000, utilization: 0.99, lastTickAgeMs: 5000, healthy: false };
      const parsed = await parsedJson({
        lifecycleDeps: mockLifecycleDeps({
          exists: vi.fn((p: string) => p === STATE_FILE),
          readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(7433)) : null)),
          fetch: vi.fn(async () => ({ ok: true, json: async () => ({ eventLoop }) })),
        }),
        clientFactory: noClient(),
      });
      expect(parsed.daemon).toEqual({
        state: "running",
        reachable: true,
        pid: 123,
        port: 7433,
        healthy: false,
        reason: "event-loop-starved",
        eventLoop,
        bearerChecks: { operator: "unknown", terminal: "unknown" },
      });
    });

    it("running but /healthz did not answer: reachable null, reason unresponsive", async () => {
      const parsed = await parsedJson({
        lifecycleDeps: mockLifecycleDeps({
          exists: vi.fn((p: string) => p === STATE_FILE),
          readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(runningState(7433)) : null)),
          isProcessAlive: vi.fn(() => true),
          fetch: vi.fn(async () => { throw new Error("timed out"); }),
        }),
        clientFactory: noClient(),
      });
      expect(parsed.daemon).toEqual({ state: "running", reachable: null, pid: 123, port: 7433, healthy: false, reason: "unresponsive", bearerChecks: { operator: "unknown", terminal: "unknown" } });
      expect(parsed.version).toEqual({ installed: CLI_VERSION, daemon: null, same: null });
    });
  });

  it("keeps exit code 1 and names the failure when the rig summary fails", async () => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url!, "http://localhost");
      if (url.pathname === "/api/rigs/summary") { res.writeHead(500, { "Content-Type": "application/json" }); res.end("{}"); return; }
      if (url.pathname === "/healthz") { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}"); return; }
      res.writeHead(404); res.end();
    });
    const port = await new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as { port: number }).port)));
    try {
      process.exitCode = undefined;
      const parsed = JSON.parse(await run(runningDeps(port), ["--json"]));
      expect(parsed.error).toMatch(/rig summary \(HTTP 500\)/);
      expect(parsed.rigs).toBeNull();
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
