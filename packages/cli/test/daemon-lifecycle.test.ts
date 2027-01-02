import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createProcessLiveness, realDeps } from "../src/commands/daemon.js";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import {
  startDaemon,
  stopDaemon,
  getDaemonStatus,
  readLogs,
  tailLogs,
  getDaemonPath,
  resolveDaemonPath,
  buildDaemonEnv,
  ensureWorkspaceScaffold,
  daemonNotRunningError,
  printDaemonNotRunning,
  daemonStatusGuard,
  bearerChecksPhrase,
  statusBearerChecks,
  STATE_FILE,
  LOG_FILE,
  OPENRIG_DIR,
  type LifecycleDeps,
  type DaemonState,
} from "../src/daemon-lifecycle.js";
import { acquireDaemonStartLock, archiveSpentReservation, markReservationRetained } from "../src/daemon-start-lock.js";

afterEach(() => vi.useRealTimers());

function cleanReceipt(pid: number): string {
  const now = new Date().toISOString();
  return JSON.stringify({ schema: "openrig.daemon-shutdown/v1", pid, startedAt: now, completedAt: now, outcome: "clean", phase: "complete", failures: [] });
}

function neverFetch(): Promise<{ ok: boolean }> {
  return new Promise(() => {});
}

function startupHealth() {
  return { ok: true, json: async () => ({ pid: 12345, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) };
}

function mockDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
  return {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => child as unknown as ChildProcess),
    fetch: vi.fn(async () => ({ ok: true })),
    isPortOccupied: vi.fn(async () => false),
    kill: vi.fn(() => { child.exitCode = 0; child.emit("exit", 0, "SIGTERM"); return true; }),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => child.exitCode === null),
    ...overrides,
  };
}

function startableDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  let spawned = false;
  const deps = mockDeps(overrides);
  const spawn = deps.spawn;
  deps.spawn = vi.fn((...args) => { spawned = true; return spawn(...args); });
  deps.fetch = overrides?.fetch ?? vi.fn(async () => {
    if (!spawned) throw new Error("refused");
    return startupHealth();
  });
  return deps;
}

function writtenState(deps: LifecycleDeps): DaemonState {
  const call = (deps.writeFile as ReturnType<typeof vi.fn>).mock.calls.find(
    (c: unknown[]) => (c[0] as string).endsWith("daemon.json")
  );
  if (!call) throw new Error("daemon.json was not written");
  return JSON.parse(call[1] as string) as DaemonState;
}

describe("Daemon Lifecycle", () => {
  it.each(["EPERM", "EACCES"])("warns and starts when state is absent and the initial probe is blocked (%s)", async (code) => {
    let probes = 0;
    const deps = startableDeps({ fetch: vi.fn(async () => { if (probes++ === 0) throw Object.assign(new Error("probe blocked"), { code }); return startupHealth(); }) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try { await startDaemon({ port: 7433 }, deps); expect(deps.spawn).toHaveBeenCalledOnce(); expect(warn).toHaveBeenCalled(); } finally { warn.mockRestore(); }
  });

  it("does not spawn when recorded process liveness is unknown and its probe is blocked", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "fixture.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({ exists: vi.fn((p: string) => p === STATE_FILE), readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : null), isProcessAlive: vi.fn(() => false), processLiveness: vi.fn(() => "unknown"), fetch: vi.fn(async () => { throw Object.assign(new Error("blocked"), { code: "EPERM" }); }) });
    await expect(startDaemon({ port: 7433 }, deps)).rejects.toThrow(/blocked the connection/i);
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("continues startup when the recorded process is definitely dead", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "fixture.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = startableDeps({ exists: vi.fn((p: string) => p === STATE_FILE), readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : null), processLiveness: vi.fn(() => "dead") });
    await startDaemon({ port: 7433 }, deps);
    expect(deps.spawn).toHaveBeenCalledOnce();
  });

  describe("start over a stale daemon.json checks the launch port before spawning", () => {
    const staleState: DaemonState = { pid: 999, port: 7433, db: "fixture.db", startedAt: "2026-01-01T00:00:00Z" };
    const stale = (state: DaemonState = staleState): Partial<LifecycleDeps> => ({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : null),
    });

    it("refuses when the recorded PID is dead and the port is held, and releases the reservation", async () => {
      const recordChild = vi.fn();
      const release = vi.fn();
      const deps = startableDeps({ ...stale(), processLiveness: vi.fn(() => "dead"), isPortOccupied: vi.fn(async () => true), acquireStartLock: () => ({ recordChild, release }) });
      const error = await startDaemon({ port: 7433, host: "127.0.0.2" }, deps).catch((e) => e as Error);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(/EADDRINUSE.*port 7433/);
      expect(error.message).toContain("--port <unused-port>");
      expect(deps.isPortOccupied).toHaveBeenCalledWith("127.0.0.2", 7433);
      expect(deps.spawn).not.toHaveBeenCalled();
      expect(deps.mkdirp).not.toHaveBeenCalled();
      expect(deps.openForAppend).not.toHaveBeenCalled();
      expect(deps.writeFile).not.toHaveBeenCalled();
      expect(recordChild).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith(false);
    });

    it("refuses when the recorded PID is alive but not an OpenRig daemon (refused probe) and the launch port is held", async () => {
      // The recorded daemon was on another port; something else now holds the one this start binds.
      const deps = startableDeps({
        ...stale({ ...staleState, port: 7999 }),
        processLiveness: vi.fn(() => "alive"),
        fetch: vi.fn(async () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); }),
        isPortOccupied: vi.fn(async () => true),
      });
      await expect(startDaemon({ port: 7433 }, deps)).rejects.toThrow(/EADDRINUSE.*port 7433/);
      expect(deps.fetch).toHaveBeenCalledWith("http://127.0.0.1:7999/healthz");
      expect(deps.isPortOccupied).toHaveBeenCalledWith("127.0.0.1", 7433);
      expect(deps.spawn).not.toHaveBeenCalled();
      expect(deps.mkdirp).not.toHaveBeenCalled();
      expect(deps.openForAppend).not.toHaveBeenCalled();
    });

    it("refuses on a real held loopback port when the recorded PID is dead", async () => {
      const listener = createServer();
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(0, "127.0.0.1", resolve);
      });
      try {
        const port = (listener.address() as { port: number }).port;
        const deps = startableDeps({ ...stale({ ...staleState, port }), processLiveness: vi.fn(() => "dead"), isPortOccupied: realDeps().isPortOccupied });
        await expect(startDaemon({ port }, deps)).rejects.toThrow(/EADDRINUSE/);
        expect(deps.spawn).not.toHaveBeenCalled();
        expect(deps.mkdirp).not.toHaveBeenCalled();
        expect(listener.listening).toBe(true);
      } finally {
        await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
      }
    });

    it("checks the launch address once and starts when the recorded PID is dead and the port is free", async () => {
      const deps = startableDeps({ ...stale(), processLiveness: vi.fn(() => "dead") });
      await startDaemon({ port: 7433 }, deps);
      expect(deps.isPortOccupied).toHaveBeenCalledOnce();
      expect(deps.isPortOccupied).toHaveBeenCalledWith("127.0.0.1", 7433);
      expect(deps.spawn).toHaveBeenCalledOnce();
    });
  });

  it("does not signal or remove state when recorded process liveness is unknown", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "fixture.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : null),
      isProcessAlive: vi.fn(() => false),
      processLiveness: createProcessLiveness({ signal: () => "not-permitted", readProcessState: () => "S" }),
      fetch: vi.fn(neverFetch),
    });
    await expect(stopDaemon(deps)).rejects.toThrow(/liveness is unknown.*no signal sent.*state preserved/i);
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(deps.kill).not.toHaveBeenCalled();
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  it.each(["EPERM", "EACCES"])("preserves a live recorded PID when its identity probe is blocked (%s)", async (code) => {
    const state: DaemonState = { pid: 999, port: 7433, db: "fixture.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : null),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(async () => { throw Object.assign(new Error("probe blocked"), { code }); }),
    });
    await expect(startDaemon({ port: 7433 }, deps)).rejects.toThrow(/blocked the connection/i);
    expect(deps.spawn).not.toHaveBeenCalled();
    await expect(stopDaemon(deps)).rejects.toThrow(/blocked.*no signal sent/i);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  // A started child whose own endpoint names its PID and reports `hosts`; `probe` scripts each later
  // request: "ok" answers, "hang" never answers (as a Mac's connection to its own Tailscale address times out),
  // any other value throws with that error code.
  function listenerStart(hosts: string[], probe: (url: string) => string) {
    const release = vi.fn();
    let spawned = false;
    const deps = startableDeps({
      acquireStartLock: () => ({ recordChild: vi.fn(), release }),
      fetch: vi.fn(async (url) => {
        if (!spawned) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
        const outcome = probe(String(url));
        if (outcome === "hang") return new Promise<never>(() => {});
        if (outcome !== "ok") throw Object.assign(new Error("listener probe failed"), { code: outcome });
        return { ok: true, json: async () => ({ pid: 12345, bind: { mode: "default", hosts, tailscaleDetected: true } }) };
      }),
    });
    const spawn = deps.spawn;
    deps.spawn = vi.fn((...args) => { spawned = true; return spawn(...args); });
    return { deps, release };
  }
  const stateWritten = (deps: LifecycleDeps) => (deps.writeFile as ReturnType<typeof vi.fn>).mock.calls.some(([file]) => file === STATE_FILE);

  it("starts and records the daemon, warning by name, when only a secondary listener is uncertain (#1714)", async () => {
    await import("@openrig/daemon/instance-initialization");
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { deps, release } = listenerStart(["127.0.0.1", "100.64.0.9"], (url) => url.includes("100.64.0.9") ? "ECONNRESET" : "ok");
      const result = startDaemon({ port: 7433, db: "openrig.sqlite" }, deps).catch((error: Error) => error);
      await vi.runAllTimersAsync();
      const outcome = await result;
      expect(outcome instanceof Error ? outcome.message : "started").toBe("started");
      expect(writtenState(deps)).toMatchObject({ pid: 12345, port: 7433 });
      expect(deps.kill).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith(false);
      const warning = errors.mock.calls.map((args) => args.join(" ")).find((line) => line.includes("100.64.0.9"));
      expect(warning).toMatch(/could not be verified/);
      expect(warning).not.toMatch(/127\.0\.0\.1/);
    } finally {
      errors.mockRestore();
    }
  });

  // A secondary listener whose check never answers (a Mac's own Tailscale address) gets a short grace, not the whole
  // readiness budget, which is for a slow primary.
  it("starts promptly with the warning when a secondary listener's check never answers", async () => {
    await import("@openrig/daemon/instance-initialization");
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const startedAt = Date.now();
      const { deps, release } = listenerStart(["127.0.0.1", "100.64.0.9"], (url) => url.includes("100.64.0.9") ? "hang" : "ok");
      const result = startDaemon({ port: 7433, db: "openrig.sqlite" }, deps).catch((error: Error) => error);
      await vi.runAllTimersAsync();
      const outcome = await result;
      expect(outcome instanceof Error ? outcome.message : "started").toBe("started");
      expect(Date.now() - startedAt).toBeLessThan(15_000);
      expect(writtenState(deps)).toMatchObject({ pid: 12345, port: 7433 });
      expect(deps.kill).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith(false);
      expect(errors.mock.calls.map((args) => args.join(" ")).find((line) => line.includes("100.64.0.9"))).toMatch(/could not be verified/);
    } finally {
      errors.mockRestore();
    }
  });

  it("a secondary listener refused after its check didn't answer still fails the start", async () => {
    await import("@openrig/daemon/instance-initialization");
    vi.useFakeTimers();
    let secondaryChecks = 0;
    const { deps, release } = listenerStart(["127.0.0.1", "100.64.0.9"], (url) =>
      url.includes("100.64.0.9") ? (++secondaryChecks === 1 ? "hang" : "ECONNREFUSED") : "ok");
    const result = startDaemon({ port: 7433, db: "openrig.sqlite" }, deps).catch((error: Error) => error);
    await vi.runAllTimersAsync();
    const error = await result;
    expect(error instanceof Error ? error.message : "started").toContain("FAILED the listener adoption gate");
    expect((error as Error).message).toContain("100.64.0.9");
    expect(deps.kill).toHaveBeenCalledWith(12345, "SIGTERM");
    expect(release).toHaveBeenCalledWith(false);
    expect(stateWritten(deps)).toBe(false);
  });

  it("a slow primary still gets the readiness budget, and a secondary that never answers then starts with the warning", async () => {
    await import("@openrig/daemon/instance-initialization");
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const startedAt = Date.now();
      // The primary listener isn't up for its first 100 seconds, far past the secondary's grace.
      const { deps } = listenerStart(["127.0.0.1", "100.64.0.9"], (url) =>
        url.includes("100.64.0.9") ? "hang" : Date.now() - startedAt < 100_000 ? "ECONNREFUSED" : "ok");
      const result = startDaemon({ port: 7433, db: "openrig.sqlite" }, deps).catch((error: Error) => error);
      await vi.runAllTimersAsync();
      const outcome = await result;
      expect(outcome instanceof Error ? outcome.message : "started").toBe("started");
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeGreaterThanOrEqual(100_000);
      expect(elapsed).toBeLessThan(115_000);
      expect(writtenState(deps)).toMatchObject({ pid: 12345 });
      expect(errors.mock.calls.map((args) => args.join(" ")).find((line) => line.includes("100.64.0.9"))).toMatch(/could not be verified/);
    } finally {
      errors.mockRestore();
    }
  });

  it("a missing listener fails the start and cleans up, even while another listener is uncertain", async () => {
    await import("@openrig/daemon/instance-initialization");
    vi.useFakeTimers();
    const { deps, release } = listenerStart(["127.0.0.1", "100.64.0.9", "100.64.0.10"], (url) =>
      url.includes("100.64.0.9") ? "ECONNRESET" : url.includes("100.64.0.10") ? "ECONNREFUSED" : "ok");
    const result = startDaemon({ port: 7433, db: "openrig.sqlite" }, deps).catch((error: Error) => error);
    await vi.runAllTimersAsync();
    const error = await result;
    expect(error instanceof Error ? error.message : "started").toContain("FAILED the listener adoption gate");
    expect((error as Error).message).toContain("100.64.0.10");
    expect(deps.kill).toHaveBeenCalledWith(12345, "SIGTERM");
    expect(release).toHaveBeenCalledWith(false);
    expect(stateWritten(deps)).toBe(false);
  });

  it("a missing secondary listener alone fails the start and cleans up", async () => {
    await import("@openrig/daemon/instance-initialization");
    vi.useFakeTimers();
    const { deps, release } = listenerStart(["127.0.0.1", "100.64.0.9"], (url) => url.includes("100.64.0.9") ? "ECONNREFUSED" : "ok");
    const result = startDaemon({ port: 7433, db: "openrig.sqlite" }, deps).catch((error: Error) => error);
    await vi.runAllTimersAsync();
    const error = await result;
    expect(error instanceof Error ? error.message : "started").toContain("FAILED the listener adoption gate");
    expect((error as Error).message).toContain("100.64.0.9");
    expect(deps.kill).toHaveBeenCalledWith(12345, "SIGTERM");
    expect(release).toHaveBeenCalledWith(false);
    expect(stateWritten(deps)).toBe(false);
  });

  // An explicit host is trimmed for its probes, so a spelling with spaces is still the primary.
  it.each([undefined, "127.0.0.1 "])("keeps the child and its reservation, without recording it, when the primary listener's own check is uncertain (host %j)", async (host) => {
    await import("@openrig/daemon/instance-initialization");
    vi.useFakeTimers();
    let primaryRequests = 0;
    // Each round reads the primary endpoint (answers), then the gate probes it again (uncertain).
    const { deps, release } = listenerStart(["127.0.0.1", "100.64.0.9"], (url) =>
      url.includes("127.0.0.1") ? (++primaryRequests % 2 === 1 ? "ok" : "ECONNRESET") : "ok");
    const result = startDaemon({ port: 7433, db: "openrig.sqlite", ...(host ? { host } : {}) }, deps).catch((error: Error) => error);
    await vi.runAllTimersAsync();
    const error = await result;
    expect(error instanceof Error ? error.message : "started").toContain("startup reservation retained");
    expect((error as Error).message).toContain("127.0.0.1");
    expect(deps.kill).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith(true);
    expect(stateWritten(deps)).toBe(false);
  });

  // Test 1: start resolves absolute daemon path (not cwd-relative)
  it("getDaemonPath resolves absolute path ending with daemon", () => {
    const daemonPath = getDaemonPath();
    expect(path.isAbsolute(daemonPath)).toBe(true);
    expect(daemonPath).toMatch(/daemon$/);
  });

  // Test 2: start constructs exact spawn command with correct env/redirect
  it("start: constructs spawn with node, daemon entry, env, and log redirect", async () => {
    const deps = startableDeps();
    await startDaemon({ port: 7433, db: "openrig.sqlite" }, deps);

    const spawnMock = deps.spawn as ReturnType<typeof vi.fn>;
    expect(spawnMock).toHaveBeenCalledOnce();

    const [cmd, args, opts] = spawnMock.mock.calls[0]!;
    expect(cmd).toBe(process.execPath);
    expect(args[0]).toContain("daemon");
    expect(args[0]).toContain("dist/index.js");
    expect(opts.env).toMatchObject({
      OPENRIG_PORT: "7433",
      OPENRIG_DB: "openrig.sqlite",
    });
    expect(opts.detached).toBe(true);
  });

  it("start: initializes the canonical instance and configured workspace before spawning", async () => {
    const created = new Set<string>();
    const written = new Map<string, string>();
    const deps = startableDeps({
      exists: vi.fn((p: string) => created.has(p) || written.has(p)),
      mkdirp: vi.fn((p: string) => { created.add(p); }),
      writeFile: vi.fn((p: string, content: string) => { written.set(p, content); }),
    });
    await startDaemon({
      port: 7433,
      db: "openrig.sqlite",
      workspaceRoot: "/tmp/openrig-workspace",
      contextRoot: "/tmp/openrig-context",
      skillsRoot: "/tmp/openrig-skills",
      topologyRoot: "/tmp/openrig-topology",
    }, deps);

    for (const root of [
      path.join(OPENRIG_DIR, "state"),
      "/tmp/openrig-context",
      path.join("/tmp/openrig-context", "system"),
      "/tmp/openrig-skills",
      path.join(OPENRIG_DIR, "specs"),
      "/tmp/openrig-topology",
      path.join(OPENRIG_DIR, "plugins"),
      path.join(OPENRIG_DIR, "run"),
      path.join(OPENRIG_DIR, "logs"),
      path.join(OPENRIG_DIR, "transcripts"),
      path.join(OPENRIG_DIR, "backups"),
      path.join(OPENRIG_DIR, "secrets"),
    ]) {
      expect(created.has(root), root).toBe(true);
    }
    expect(written.get(path.join(OPENRIG_DIR, "config.json"))).toBe("{}\n");
    expect(created.has("/tmp/openrig-workspace")).toBe(true);
    expect(created.has(path.join("/tmp/openrig-workspace", "missions"))).toBe(true);
    expect(created.has(path.join("/tmp/openrig-workspace", "exhaust"))).toBe(true);
    expect(written.get(path.join("/tmp/openrig-workspace", "SPEC.md"))).toContain("intent: Organize this project's durable work");
    expect(written.get(path.join("/tmp/openrig-workspace", "project.yaml"))).toContain("schema: openrig.project/v0alpha1");
    expect(written.get(path.join("/tmp/openrig-workspace", "workspace.yaml"))).toContain("schema: openrig.workspace/v0alpha1");
    expect(written.get(path.join("/tmp/openrig-workspace", ".gitignore"))).toContain("/exhaust/");
  });

  it("start: refuses an exact user-owned type conflict before any write or spawn", async () => {
    const conflict = "/tmp/openrig-context";
    const deps = startableDeps({
      pathKind: vi.fn((candidate: string) => candidate === conflict ? "file" : "missing"),
    });

    await expect(startDaemon({ contextRoot: conflict }, deps)).rejects.toThrow(
      `${conflict}: expected directory, found file`,
    );
    expect(deps.mkdirp).not.toHaveBeenCalled();
    expect(deps.writeFile).not.toHaveBeenCalled();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  // Test 3: start waits for healthz, writes daemon.json with pid+port+db+startedAt
  it("start: writes daemon.json with pid, port, db, startedAt after healthz", async () => {
    const deps = startableDeps();
    const result = await startDaemon({ port: 8000, db: "test.sqlite" }, deps);

    expect(result.pid).toBe(12345);
    expect(result.port).toBe(8000);
    expect(result.db).toBe("test.sqlite");
    expect(result.startedAt).toBeDefined();

    const state = writtenState(deps);
    expect(state.pid).toBe(12345);
    expect(state.port).toBe(8000);
    expect(state.db).toBe("test.sqlite");
    expect(state.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  // `rig daemon start --port 0` gave the child port 0 and probed :0, so it never saw its own child ready and kept the
  // start reservation, while the child listened on a port nothing recorded.
  it("start: port 0 uses one free port for the child, the readiness probe and daemon.json", async () => {
    const pickFreePort = vi.fn(async () => 41234);
    const deps = startableDeps({ pickFreePort });
    const result = await startDaemon({ port: 0, db: "test.sqlite" }, deps);

    expect(pickFreePort).toHaveBeenCalledWith("127.0.0.1");
    const [, , opts] = (deps.spawn as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(opts.env.OPENRIG_PORT).toBe("41234");
    expect(deps.fetch).toHaveBeenCalledWith("http://127.0.0.1:41234/healthz");
    expect((deps.fetch as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0])).not.toContainEqual(expect.stringContaining(":0/"));
    expect(result.port).toBe(41234);
    expect(writtenState(deps).port).toBe(41234);
  });

  it("start: port 0 without an injected picker gets a free port from the OS", async () => {
    const deps = startableDeps();
    const result = await startDaemon({ port: 0, db: "test.sqlite" }, deps);

    expect(result.port).toBeGreaterThan(0);
    const [, , opts] = (deps.spawn as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(opts.env.OPENRIG_PORT).toBe(String(result.port));
    expect(deps.fetch).toHaveBeenCalledWith(`http://127.0.0.1:${result.port}/healthz`);
    expect(writtenState(deps).port).toBe(result.port);
  });

  // Test 4: start already running -> error
  it("start: already running -> throws error", async () => {
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 99, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" });
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
    });

    await expect(startDaemon({}, deps)).rejects.toThrow(/already running/i);
  });

  it("start: recovered running daemon without daemon.json -> throws instead of spawning duplicate", async () => {
    const deps = mockDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn(async (url: string) => {
        expect(url).toBe("http://127.0.0.1:7433/healthz");
        return { ok: true };
      }),
    });

    await expect(startDaemon({}, deps)).rejects.toThrow(/already running/i);
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("start: no state and a hanging initial probe still starts and verifies its own child", async () => {
    vi.useFakeTimers();
    const deps = startableDeps({ fetch: vi.fn().mockImplementationOnce(neverFetch).mockResolvedValue(startupHealth()) });
    const pending = startDaemon({ port: 7433 }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();

    expect(await pending).toMatchObject({ pid: 12345, port: 7433 });
    expect(deps.spawn).toHaveBeenCalledOnce();
    expect(deps.fetch).toHaveBeenCalledTimes(3); // initial probe, child identity, listener
    expect(writtenState(deps).pid).toBe(12345);
    expect(deps.kill).not.toHaveBeenCalled();
  });

  it("start: a timed-out no-state probe on an occupied port refuses before any initialization", async () => {
    vi.useFakeTimers();
    const deps = mockDeps({ fetch: vi.fn(neverFetch), isPortOccupied: vi.fn(async () => true) });
    const pending = startDaemon({ port: 17433, host: "127.0.0.2" }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    expect((await pending).message).toMatch(/EADDRINUSE.*port 17433/);
    expect((await pending).message).toContain("--port <unused-port>");
    expect(deps.isPortOccupied).toHaveBeenCalledWith("127.0.0.2", 17433);
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(deps.mkdirp).not.toHaveBeenCalled();
    expect(deps.writeFile).not.toHaveBeenCalled();
    expect(deps.openForAppend).not.toHaveBeenCalled();
    expect(deps.kill).not.toHaveBeenCalled();
  });

  it.each([
    ["resets the connection", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
    ["is blocked", Object.assign(new Error("connect EPERM"), { code: "EPERM" })],
  ])("start: a no-state probe that %s on an occupied port refuses before any initialization", async (_case, failure) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const deps = mockDeps({ fetch: vi.fn(async () => { throw failure; }), isPortOccupied: vi.fn(async () => true) });
    const outcome = await startDaemon({ port: 17433, host: "127.0.0.2" }, deps).catch((error) => error as Error);
    expect((outcome as Error).message).toMatch(/EADDRINUSE.*port 17433/);
    expect(deps.isPortOccupied).toHaveBeenCalledWith("127.0.0.2", 17433);
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(deps.openForAppend).not.toHaveBeenCalled();
  });

  it("start: an immediate connection refusal does not bind-probe the port", async () => {
    const deps = startableDeps();
    await startDaemon({}, deps);
    expect(deps.isPortOccupied).not.toHaveBeenCalled();
    expect(deps.spawn).toHaveBeenCalledOnce();
  });

  it("start: reads only this launch's log bytes when its child exits", async () => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const deps = mockDeps({
      fetch: vi.fn().mockRejectedValue(new Error("refused")),
      fileSize: vi.fn(() => 1_000_000),
      readFile: vi.fn((p: string) => { if (p === LOG_FILE) throw new Error("whole log read"); return null; }),
      readFileFrom: vi.fn(() => "Error: listen EADDRINUSE\n"),
      spawn: vi.fn(() => {
        setTimeout(() => { child.exitCode = 1; child.emit("exit", 1, null); }, 1);
        return child as unknown as ChildProcess;
      }),
    });
    const pending = startDaemon({}, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    expect((await pending).message).toContain("EADDRINUSE");
    expect(deps.fileSize).toHaveBeenCalledWith(LOG_FILE);
    expect(deps.readFileFrom).toHaveBeenCalledWith(LOG_FILE, 1_000_000);
  });

  it("start: a bind failure after a hanging initial probe reports the occupied port without publishing state", async () => {
    vi.useFakeTimers();
    let log = "Earlier daemon log\n";
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const deps = mockDeps({
      fetch: vi.fn(neverFetch),
      readFile: vi.fn((p: string) => p === LOG_FILE ? log : null),
      spawn: vi.fn(() => {
        setTimeout(() => {
          log += "Error: listen EADDRINUSE: address already in use 127.0.0.1:7433\n";
          child.exitCode = 1;
          child.emit("exit", 1, null);
        }, 1);
        return child as unknown as ChildProcess;
      }),
    });
    const pending = startDaemon({ port: 7433 }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    const error = await pending;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/EADDRINUSE.*port 7433/);
    expect(error.message).toContain("--port <unused-port>");
    expect(deps.writeFile).not.toHaveBeenCalledWith(STATE_FILE, expect.anything());
    expect(deps.kill).not.toHaveBeenCalled();
  });

  it("start: a child that exits because its native module doesn't match this Node says so, with the fix", async () => {
    vi.useFakeTimers();
    let log = "Earlier daemon log\n";
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const deps = mockDeps({
      fetch: vi.fn().mockRejectedValue(new Error("refused")),
      readFile: vi.fn((p: string) => p === LOG_FILE ? log : null),
      spawn: vi.fn(() => {
        setTimeout(() => {
          log += [
            "Error: The module '/opt/openrig/node_modules/better-sqlite3/build/Release/better_sqlite3.node'",
            "was compiled against a different Node.js version using",
            "NODE_MODULE_VERSION 127. This version of Node.js requires",
            "NODE_MODULE_VERSION 141.",
            "code: 'ERR_DLOPEN_FAILED'",
          ].join("\n") + "\n";
          child.exitCode = 1;
          child.emit("exit", 1, null);
        }, 1);
        return child as unknown as ChildProcess;
      }),
    });
    const pending = startDaemon({ port: 7433 }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    const error = await pending;

    expect(error.message).toMatch(/exited before startup completed \(code 1/);
    expect(error.message).toContain("better-sqlite3 could not load because its native binary does not match the active Node runtime");
    expect(error.message).toContain("Fix: switch back to the Node version used when @openrig/cli was installed");
    expect(error.message).not.toContain("See ");
    expect(deps.writeFile).not.toHaveBeenCalledWith(STATE_FILE, expect.anything());
  });

  it("start: a child whose native binary is damaged says it couldn't load, without claiming a Node mismatch", async () => {
    vi.useFakeTimers();
    let log = "Earlier daemon log\n";
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const deps = mockDeps({
      fetch: vi.fn().mockRejectedValue(new Error("refused")),
      readFile: vi.fn((p: string) => p === LOG_FILE ? log : null),
      spawn: vi.fn(() => {
        setTimeout(() => {
          // ERR_DLOPEN_FAILED with no ABI words: a binary that isn't a loadable library, not one built for another Node.
          log += [
            "Error: /opt/openrig/node_modules/better-sqlite3/prebuilds/linux-x64.node: file too short",
            "at Module._extensions..node (node:internal/modules/cjs/loader:1921:18)",
            "code: 'ERR_DLOPEN_FAILED'",
          ].join("\n") + "\n";
          child.exitCode = 1;
          child.emit("exit", 1, null);
        }, 1);
        return child as unknown as ChildProcess;
      }),
    });
    const pending = startDaemon({ port: 7433 }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    const error = await pending;

    expect(error.message).toMatch(/exited before startup completed \(code 1/);
    expect(error.message).toContain("better-sqlite3 could not load its native binary (damaged, or built for another system).");
    expect(error.message).toContain("Recent daemon log: Error: /opt/openrig/node_modules/better-sqlite3/prebuilds/linux-x64.node: file too short");
    expect(error.message).toContain("Fix: reinstall @openrig/cli with the tool you installed it with");
    expect(error.message).not.toContain("does not match the active Node runtime");
    expect(error.message).not.toContain("switch back to the Node version");
  });

  it("start: a child that exits with the daemon's listen-failure line reports that line", async () => {
    vi.useFakeTimers();
    let log = "Earlier daemon log\n";
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const deps = mockDeps({
      fetch: vi.fn().mockRejectedValue(new Error("refused")),
      readFile: vi.fn((p: string) => p === LOG_FILE ? log : null),
      spawn: vi.fn(() => {
        setTimeout(() => {
          log += "OPENRIG_LISTEN_FAILED EADDRNOTAVAIL 100.64.0.9:7433 listen EADDRNOTAVAIL: address not available 100.64.0.9:7433\n";
          child.exitCode = 69;
          child.emit("exit", 69, null);
        }, 1);
        return child as unknown as ChildProcess;
      }),
    });
    const pending = startDaemon({ port: 7433 }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    const error = await pending;

    expect(error.message).toMatch(/exited before startup completed \(code 69/);
    expect(error.message).toContain("OPENRIG_LISTEN_FAILED EADDRNOTAVAIL 100.64.0.9:7433 listen EADDRNOTAVAIL: address not available 100.64.0.9:7433");
    expect(error.message).not.toContain("See ");
    expect(deps.writeFile).not.toHaveBeenCalledWith(STATE_FILE, expect.anything());
  });

  it("start reports the current child's database-conflict stop and one-start remedy", async () => {
    await import("@openrig/daemon/instance-initialization");
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const reason = "OPENRIG_DB_CONFLICT: Another live daemon holds /fixture/shared.sqlite. To proceed once, run rig daemon start --allow-db-conflict.";
    const deps = mockDeps({
      fetch: vi.fn().mockRejectedValue(new Error("refused")),
      readFileFrom: vi.fn(() => `Error: ${reason}\n`),
      spawn: vi.fn(() => {
        setTimeout(() => { child.exitCode = 1; child.emit("exit", 1, null); }, 1);
        return child as unknown as ChildProcess;
      }),
    });
    const pending = startDaemon({}, deps).catch(error => error as Error);
    await vi.runAllTimersAsync();
    expect((await pending).message).toContain(reason);
    expect(deps.writeFile).not.toHaveBeenCalledWith(STATE_FILE, expect.anything());
  });

  it("start: an old bind error is not attributed to a new child's unrelated exit", async () => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const deps = mockDeps({
      fetch: vi.fn().mockRejectedValue(new Error("refused")),
      readFile: vi.fn((p: string) => p === LOG_FILE ? "Old error: EADDRINUSE\n" : null),
      spawn: vi.fn(() => {
        setTimeout(() => { child.exitCode = 1; child.emit("exit", 1, null); }, 1);
        return child as unknown as ChildProcess;
      }),
    });
    const pending = startDaemon({}, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    const error = await pending;

    expect(error.message).toMatch(/exited before startup completed/);
    expect(error.message).not.toContain("EADDRINUSE");
    expect(error.message).toContain(LOG_FILE);
  });

  it("start: a real held loopback port prevents spawning after the no-state timeout", async () => {
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    try {
      const port = (listener.address() as { port: number }).port;
      const deps = startableDeps({
        fetch: vi.fn().mockImplementationOnce(neverFetch).mockResolvedValue(startupHealth()),
        isPortOccupied: realDeps().isPortOccupied,
      });
      await expect(startDaemon({ port }, deps)).rejects.toThrow(/EADDRINUSE/);
      expect(deps.spawn).not.toHaveBeenCalled();
      expect(deps.mkdirp).not.toHaveBeenCalled();
      expect(deps.writeFile).not.toHaveBeenCalled();
      expect(listener.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("exclusive bind releases a free port and treats other bind failures as indeterminate", async () => {
    const deps = realDeps();
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    const port = (listener.address() as { port: number }).port;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    expect(await deps.isPortOccupied!("127.0.0.1", port)).toBe(false);
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(port, "127.0.0.1", resolve);
    });
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    expect(await deps.isPortOccupied!("203.0.113.1", port)).toBe(false); // EADDRNOTAVAIL
    expect(await deps.isPortOccupied!("127.0.0.1", -1)).toBe(false); // synchronous bind error
  });

  it("production log reads use a byte offset, preserve old-error absence and handle truncation", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-start-log-"));
    const log = path.join(root, "daemon.log");
    const deps = realDeps();
    try {
      fs.writeFileSync(log, "Older 🐢 EADDRINUSE\n".repeat(10_000));
      const offset = deps.fileSize!(log);
      expect(offset).toBe(fs.statSync(log).size);
      expect(deps.readFileFrom!(log, offset)).toBe("");
      const appended = "New 🐢 unrelated failure\n";
      fs.appendFileSync(log, appended);
      const read = vi.spyOn(fs, "readSync");
      try {
        expect(deps.readFileFrom!(log, offset)).toBe(appended);
        expect(read).toHaveBeenCalledWith(expect.any(Number), expect.any(Buffer), 0, Buffer.byteLength(appended), offset);
      } finally { read.mockRestore(); }
      fs.writeFileSync(log, "New EADDRINUSE\n");
      expect(deps.readFileFrom!(log, offset)).toBe("New EADDRINUSE\n");
      expect(deps.fileSize!(path.join(root, "absent"))).toBe(0);
      expect(deps.readFileFrom!(path.join(root, "absent"), 0)).toBeNull();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  // Test 5: stop reads pid from daemon.json, sends SIGTERM, removes daemon.json
  it("stop: reads pid, sends SIGTERM, removes daemon.json", async () => {
    const state: DaemonState = { pid: 555, port: 7433, db: "openrig.sqlite", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return p.endsWith("daemon-shutdown.json") ? cleanReceipt(555) : null;
      }),
      fetch: vi.fn().mockResolvedValueOnce({ ok: true }).mockRejectedValue(new Error("refused")),
      isProcessAlive: vi.fn()
        .mockReturnValueOnce(true)   // first check: alive
        .mockReturnValueOnce(false), // after kill: dead
    });

    await stopDaemon(deps);

    expect(deps.kill).toHaveBeenCalledWith(555, "SIGTERM");
    expect(deps.removeFile).toHaveBeenCalledWith(STATE_FILE);
  });

  // Test 6: stop not running -> clean message (no throw)
  it("stop: not running -> does not throw", async () => {
    const deps = mockDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn(async () => { throw new Error("refused"); }),
    });

    // Should not throw
    await expect(stopDaemon(deps)).resolves.toBe("no-target");
  });

  it("stop: recovered running daemon without daemon.json -> throws honest error", async () => {
    const deps = mockDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn(async (url: string) => {
        expect(url).toBe("http://127.0.0.1:7433/healthz");
        return { ok: true };
      }),
    });

    await expect(stopDaemon(deps)).rejects.toThrow(/state is missing|cannot stop safely/i);
    expect(deps.kill).not.toHaveBeenCalled();
  });

  // Test 7: status reads port from daemon.json, reports running with port
  it("status: running daemon (pid alive + healthz ok) -> { state: 'running', port, pid }", async () => {
    const state: DaemonState = { pid: 777, port: 9000, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(async () => ({ ok: true })),
    });

    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running");
    expect(status.port).toBe(9000);
    expect(status.pid).toBe(777);
    // Must have checked healthz
    expect(deps.fetch).toHaveBeenCalledWith("http://127.0.0.1:9000/healthz");
  });

  // Test 8: status stopped (no daemon.json) -> reports stopped
  it("status: no daemon.json -> { state: 'stopped' }", async () => {
    const deps = mockDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn(async () => { throw new Error("refused"); }),
    });

    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("stopped");
  });

  // OPR.0.4.2.1 — the daemon-status probe must settle a transient /healthz failure across the
  // post-restart listener bind window (bounded retry) and report the ACTUAL /healthz answer,
  // not a false 'down'/'unhealthy'. Repro (RED) + regression guards (must not mask a genuine down).
  it("OPR.0.4.2.1 status: pid alive, probe fails once then /healthz answers -> running + healthy (bind window settles)", async () => {
    const state: DaemonState = { pid: 777, port: 9000, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    let calls = 0;
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
      isProcessAlive: vi.fn(() => true),
      sleep: async () => {},
      fetch: vi.fn(async () => {
        calls++;
        if (calls === 1) throw new Error("connect ECONNREFUSED"); // listener not yet accepting
        return { ok: true };
      }),
    });
    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(true); // settled to the real answer, not a transient false-negative
    expect((deps.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2); // retried
  });

  it("OPR.0.4.2.1 status: no daemon.json, probe fails once then /healthz answers -> running, not stopped", async () => {
    let calls = 0;
    const deps = mockDeps({
      exists: vi.fn(() => false),
      sleep: async () => {},
      fetch: vi.fn(async () => { calls++; if (calls === 1) throw new Error("ECONNREFUSED"); return { ok: true }; }),
    });
    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running"); // NOT a false "stopped"
  });

  it("OPR.0.4.2.1 regression: genuine down (probe always fails, no state) -> stopped after HARD-BOUNDED retries", async () => {
    let calls = 0;
    const deps = mockDeps({
      exists: vi.fn(() => false),
      sleep: async () => {},
      fetch: vi.fn(async () => { calls++; throw new Error("ECONNREFUSED"); }),
    });
    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("stopped"); // bounded budget expires -> honestly stopped, never masked
    expect(calls).toBeLessThanOrEqual(8); // hard cap — no unbounded hammering / hang
  });

  it("OPR.0.4.2.1 regression: pid alive but healthz never answers -> running + healthy:false (no false healthy)", async () => {
    const state: DaemonState = { pid: 777, port: 9000, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
      isProcessAlive: vi.fn(() => true),
      sleep: async () => {},
      fetch: vi.fn(async () => { throw new Error("refused"); }),
    });
    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running"); // pid alive
    expect(status.healthy).toBe(false); // never answered -> honestly unhealthy, not falsely healthy
  });

  it("status: no daemon.json but configured healthz responds -> running without pid", async () => {
    const savedPort = process.env["OPENRIG_PORT"];
    const savedHost = process.env["OPENRIG_HOST"];
    process.env["OPENRIG_PORT"] = "7555";
    process.env["OPENRIG_HOST"] = "127.0.0.1";
    try {
      const deps = mockDeps({
        exists: vi.fn(() => false),
        fetch: vi.fn(async (url: string) => {
          expect(url).toBe("http://127.0.0.1:7555/healthz");
          return { ok: true };
        }),
      });

      const status = await getDaemonStatus(deps);
      expect(status).toEqual({
        state: "running",
        // No record of it here: rig daemon restart may refuse to stop it.
        restartMayRefuse: "no-record",
        host: "127.0.0.1",
        port: 7555,
        healthy: true,
        // Its /healthz named no host id, so whose daemon it is couldn't be told: used as before, with a warning.
        ownerUnread: "daemon",
      });
    } finally {
      if (savedPort === undefined) delete process.env["OPENRIG_PORT"];
      else process.env["OPENRIG_PORT"] = savedPort;
      if (savedHost === undefined) delete process.env["OPENRIG_HOST"];
      else process.env["OPENRIG_HOST"] = savedHost;
    }
  });

  // A status read must preserve target identity when its shutdown is unverified.
  it("status: stale with no shutdown receipt -> preserves unverified target", async () => {
    const state: DaemonState = { pid: 888, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => false),
    });

    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("stale");
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  // Test 10: start --port flag stored in daemon.json and forwarded to env
  it("start: custom port stored in daemon.json and forwarded to spawn env", async () => {
    const deps = startableDeps();
    await startDaemon({ port: 9999 }, deps);

    const state = writtenState(deps);
    expect(state.port).toBe(9999);

    const spawnMock = deps.spawn as ReturnType<typeof vi.fn>;
    const env = spawnMock.mock.calls[0]![2].env;
    expect(env.OPENRIG_PORT).toBe("9999");
  });

  // Test 11: start invoked from different cwd -> still resolves correct daemon path
  it("getDaemonPath is stable regardless of cwd", () => {
    const path1 = getDaemonPath();
    // Simulate different cwd by just proving the path is absolute and based on import.meta
    // (cwd doesn't affect path.resolve from import.meta.dirname)
    expect(path.isAbsolute(path1)).toBe(true);
    expect(path1).toContain("daemon");
  });

  // Test 12: logs reads daemon.log content
  it("readLogs: returns daemon.log content when file exists", () => {
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === LOG_FILE),
      readFile: vi.fn((p: string) => {
        if (p === LOG_FILE) return "line1\nline2\n";
        return null;
      }),
    });

    const content = readLogs(deps);
    expect(content).toBe("line1\nline2\n");
  });

  // Test 13: logs no log file -> returns null
  it("readLogs: no log file -> returns null", () => {
    const deps = mockDeps({
      exists: vi.fn(() => false),
    });

    const content = readLogs(deps);
    expect(content).toBeNull();
  });

  // Test 14: CLI delegation: daemon status command uses injected deps
  it("daemonCommand(deps) status calls getDaemonStatus with injected deps", async () => {
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");

    const deps = mockDeps({
      exists: vi.fn(() => false), // no daemon.json + no healthy daemon -> stopped
      fetch: vi.fn(async () => { throw new Error("refused"); }),
    });

    const program = new Command();
    program.addCommand(daemonCommand(deps));

    // Capture console output
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await program.parseAsync(["node", "rig", "daemon", "status"]);
    } finally {
      console.log = origLog;
    }

    // deps.exists was called (proving delegation happened through injected deps)
    expect(deps.exists).toHaveBeenCalled();
    // Output should reflect stopped status
    expect(logs.join("\n")).toMatch(/stopped/i);
  });

  it("daemonCommand status omits pid when daemon is recovered without state", async () => {
    const savedPort = process.env["OPENRIG_PORT"];
    const savedHost = process.env["OPENRIG_HOST"];
    process.env["OPENRIG_PORT"] = "7555";
    process.env["OPENRIG_HOST"] = "127.0.0.1";
    try {
      const { daemonCommand } = await import("../src/commands/daemon.js");
      const { Command } = await import("commander");
      const deps = mockDeps({
        exists: vi.fn(() => false),
        fetch: vi.fn(async () => ({ ok: true })),
      });

      const program = new Command();
      program.addCommand(daemonCommand(deps));

      const logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => logs.push(args.join(" "));

      try {
        await program.parseAsync(["node", "rig", "daemon", "status"]);
      } finally {
        console.log = origLog;
      }

      const output = logs.join("\n");
      expect(output).toContain("Daemon running on port 7555");
      expect(output).not.toContain("pid undefined");
    } finally {
      if (savedPort === undefined) delete process.env["OPENRIG_PORT"];
      else process.env["OPENRIG_PORT"] = savedPort;
      if (savedHost === undefined) delete process.env["OPENRIG_HOST"];
      else process.env["OPENRIG_HOST"] = savedHost;
    }
  });

  it("daemonCommand stop surfaces missing-state recovery error instead of claiming success", async () => {
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");
    const deps = mockDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn(async () => ({ ok: true })),
    });

    const program = new Command();
    program.addCommand(daemonCommand(deps));

    const logs: string[] = [];
    const origErr = console.error;
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;
    console.error = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await program.parseAsync(["node", "rig", "daemon", "stop"]);
    } finally {
      console.error = origErr;
    }

    expect(logs.join("\n")).toMatch(/state is missing|cannot stop safely/i);
    expect(process.exitCode).toBe(1);
    process.exitCode = savedExitCode;
  });

  it("S4b RED: daemon stop refuses success when the addressed OPENRIG_URL listener is still up", async () => {
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");
    const savedUrl = process.env.OPENRIG_URL;
    const savedExitCode = process.exitCode;
    process.env.OPENRIG_URL = "http://127.0.0.1:7555";
    process.exitCode = undefined;
    const state: DaemonState = { pid: 555, port: 7433, db: "openrig.sqlite", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : null),
      isProcessAlive: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false),
      fetch: vi.fn(async () => ({ ok: true })),
    });
    const program = new Command();
    program.addCommand(daemonCommand(deps));
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => out.push(args.join(" "));
    console.error = (...args: unknown[]) => err.push(args.join(" "));
    try {
      await program.parseAsync(["node", "rig", "daemon", "stop"]);
      expect(process.exitCode).toBe(1);
      expect(out.join("\n")).not.toContain("Daemon stopped");
      expect(err.join("\n")).toContain("http://127.0.0.1:7555");
      expect(err.join("\n")).toMatch(/healthz|health check/i);
      expect(err.join("\n")).toMatch(/does not match.*no signal sent/i);
      expect(deps.kill).not.toHaveBeenCalled();
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = savedExitCode;
      if (savedUrl === undefined) delete process.env.OPENRIG_URL;
      else process.env.OPENRIG_URL = savedUrl;
    }
  });

  it("S4b RED: a daemon that ignores SIGTERM reports the target, health check, and still-listening effect", async () => {
    vi.useFakeTimers();
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");
    const savedUrl = process.env.OPENRIG_URL;
    const savedExitCode = process.exitCode;
    process.env.OPENRIG_URL = "http://127.0.0.1:7555";
    process.exitCode = undefined;
    const state: DaemonState = { pid: 555, port: 7555, db: "openrig.sqlite", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : null),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(async () => ({ ok: true })),
    });
    const program = new Command();
    program.addCommand(daemonCommand(deps));
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => out.push(args.join(" "));
    console.error = (...args: unknown[]) => err.push(args.join(" "));
    try {
      const stop = program.parseAsync(["node", "rig", "daemon", "stop"]);
      await vi.runAllTimersAsync();
      await stop;
      expect(process.exitCode).toBe(1);
      expect(out.join("\n")).not.toContain("Daemon stopped");
      expect(err.join("\n")).toContain("http://127.0.0.1:7555");
      expect(err.join("\n")).toMatch(/healthz|health check/i);
      expect(err.join("\n")).toMatch(/still listening/i);
    } finally {
      console.log = origLog;
      console.error = origErr;
      vi.useRealTimers();
      process.exitCode = savedExitCode;
      if (savedUrl === undefined) delete process.env.OPENRIG_URL;
      else process.env.OPENRIG_URL = savedUrl;
    }
  });

  it("S4b RED: daemon stop prints success only after the addressed target verifies down", async () => {
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");
    const savedUrl = process.env.OPENRIG_URL;
    const savedExitCode = process.exitCode;
    process.env.OPENRIG_URL = "http://127.0.0.1:7555";
    process.exitCode = undefined;
    const state: DaemonState = { pid: 555, port: 7555, db: "openrig.sqlite", startedAt: "2026-01-01T00:00:00Z" };
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : p.endsWith("daemon-shutdown.json") ? cleanReceipt(555) : null),
      isProcessAlive: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false),
      fetch,
    });
    const program = new Command();
    program.addCommand(daemonCommand(deps));
    const out: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => out.push(args.join(" "));
    try {
      await program.parseAsync(["node", "rig", "daemon", "stop"]);
      expect(process.exitCode).toBeUndefined();
      expect(out.join("\n")).toContain("Daemon stopped");
      expect(fetch.mock.calls.length).toBeGreaterThan(1);
      expect(fetch).toHaveBeenLastCalledWith("http://127.0.0.1:7555/healthz");
    } finally {
      console.log = origLog;
      process.exitCode = savedExitCode;
      if (savedUrl === undefined) delete process.env.OPENRIG_URL;
      else process.env.OPENRIG_URL = savedUrl;
    }
  });

  // Test 15: start creates ~/.openrig directory if missing
  it("start: creates OPENRIG_DIR if missing", async () => {
    const deps = startableDeps();
    await startDaemon({ port: 7433 }, deps);

    expect(deps.mkdirp).toHaveBeenCalledWith(OPENRIG_DIR);
  });

  // Test 16: logs --follow passes follow flag to tailLogs
  it("tailLogs: called with follow=true invokes follow behavior", () => {
    const spawnFn = vi.fn(() => ({ pid: 1, unref: vi.fn(), on: vi.fn() }) as unknown as ChildProcess);
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === LOG_FILE),
      spawn: spawnFn,
    });

    tailLogs(deps, { follow: true });

    // The installed Node runtime runs the bundled log follower (src/log-tail.ts) without a Unix tail dependency.
    expect(spawnFn).toHaveBeenCalledOnce();
    const [cmd, args] = spawnFn.mock.calls[0]!;
    expect(cmd).toBe(process.execPath);
    expect(args).toEqual([fileURLToPath(new URL("../src/log-tail.js", import.meta.url)), LOG_FILE, "--follow"]);
  });

  // Test 17: pid alive + healthz failure -> running with healthy=false, daemon.json preserved
  it("status: pid alive but healthz fails -> running, healthy=false, state preserved", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(async () => { throw new Error("connection refused"); }),
    });

    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(false);
    expect(status.pid).toBe(999);
    expect(status.port).toBe(7433);
    // daemon.json must NOT be deleted — stop still needs the pid
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  it("status: hanging healthz probe resolves boundedly as unhealthy instead of hanging forever", async () => {
    vi.useFakeTimers();
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(() => neverFetch()),
    });

    const statusPromise = getDaemonStatus(deps);
    await vi.runAllTimersAsync();
    const status = await statusPromise;

    expect(status.state).toBe("running");
    expect(status.healthy).toBe(false);
    vi.useRealTimers();
  });

  // Test 18: stop with process that won't die -> throws, daemon.json preserved
  it("stop: process survives SIGTERM -> throws, daemon.json NOT removed", async () => {
    const state: DaemonState = { pid: 111, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true), // never dies
    });

    // The report names when SIGTERM was requested: the clock read just before kill.
    vi.useFakeTimers({ now: new Date("2026-10-22T12:00:00.000Z") });
    try {
      const stopped = stopDaemon(deps).catch((e: Error) => e);
      await vi.runAllTimersAsync();
      expect((await stopped as Error).message).toMatch(/did not exit.*SIGTERM requested at 2026-10-22T12:00:00\.000Z/i);
    } finally {
      vi.useRealTimers();
    }
    expect(deps.kill).toHaveBeenCalledWith(111, "SIGTERM");
    // daemon.json must NOT be deleted — process is still running
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  it("stop: an already-dead target names no SIGTERM request time", async () => {
    const state: DaemonState = { pid: 111, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
      fetch: vi.fn(async () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); }),
      isProcessAlive: vi.fn(() => false),
    });

    const error = await stopDaemon(deps).catch((e: Error) => e) as Error;
    expect(error.message).toMatch(/drain completion unverified/);
    expect(error.message).not.toMatch(/SIGTERM requested/);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  // Test 19: start with stale PID (pid alive but healthz fails) -> allows start (PID reuse safety)
  it("start: stale PID (alive but not rig) -> proceeds to start new daemon", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    let fetchCount = 0;
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      // First fetch (verify existing PID): fails -> stale PID
      // Subsequent fetches (healthz poll for new daemon): succeed
      fetch: vi.fn(async () => {
        fetchCount++;
        if (fetchCount === 1) throw new Error("connection refused");
        return startupHealth();
      }),
    });

    const result = await startDaemon({ port: 7433 }, deps);
    expect(result.pid).toBe(12345); // new daemon spawned
  });

  it("start: hanging healthz probe on existing pid throws unresponsive error instead of spawning a second daemon", async () => {
    vi.useFakeTimers();
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(() => neverFetch()),
    });

    const startPromise = startDaemon({ port: 7433 }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    const error = await startPromise;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/unresponsive/i);
    expect(deps.spawn).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  // A reused PID must receive no signal and must not erase unresolved stop identity.
  it("stop: stale PID (alive but not rig) -> preserves state, does not kill", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(async () => { throw new Error("connection refused"); }),
    });

    await expect(stopDaemon(deps)).rejects.toThrow(/identity is not confirmed/);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  it("stop: hanging healthz probe still issues SIGTERM and reports the unavailable final probe", async () => {
    vi.useFakeTimers();
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn()
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false),
      fetch: vi.fn(() => neverFetch()),
    });

    const stopPromise = expect(stopDaemon(deps)).rejects.toThrow(/unverified.*listener unavailable/i);
    await vi.runAllTimersAsync();
    await stopPromise;

    expect(deps.kill).toHaveBeenCalledWith(999, "SIGTERM");
    expect(deps.removeFile).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  // Test 21: malformed daemon.json -> treated as stopped, no crash
  it("malformed daemon.json -> getDaemonStatus returns stopped", async () => {
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return "NOT VALID JSON {{{";
        return null;
      }),
      fetch: vi.fn(async () => { throw new Error("refused"); }),
    });

    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("stopped");
  });

  // Test 22: malformed daemon.json -> startDaemon proceeds (treats as no state)
  it("malformed daemon.json -> startDaemon proceeds normally", async () => {
    const deps = startableDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return "GARBAGE";
        return null;
      }),
    });

    const result = await startDaemon({ port: 7433 }, deps);
    expect(result.pid).toBe(12345);
  });

  // Test 23: start with unhealthy rig daemon (healthz responds non-ok) -> blocks start
  it("start: unhealthy rig daemon (healthz responds) -> throws already running", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      // healthz responds (even if not ok) → port is ours → rig
      fetch: vi.fn(async () => ({ ok: false })),
    });

    await expect(startDaemon({ port: 7433 }, deps)).rejects.toThrow(/already running/i);
  });

  // Test 24: stop with unhealthy rig daemon -> still sends SIGTERM (it's our process)
  it("stop: unhealthy rig daemon -> sends SIGTERM", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return p.endsWith("daemon-shutdown.json") ? cleanReceipt(999) : null;
      }),
      isProcessAlive: vi.fn()
        .mockReturnValueOnce(true)  // checkPid: alive
        .mockReturnValueOnce(false), // after kill: dead
      // healthz responds (non-ok) → still rig
      fetch: vi.fn().mockResolvedValueOnce({ ok: false }).mockRejectedValue(new Error("refused")),
    });

    await stopDaemon(deps);
    expect(deps.kill).toHaveBeenCalledWith(999, "SIGTERM");
    expect(deps.removeFile).toHaveBeenCalledWith(STATE_FILE);
  });

  // Test 25: start spawns process.execPath, not bare "node"
  it("start: spawns process.execPath as the Node binary", async () => {
    const deps = startableDeps();
    await startDaemon({ port: 7433, db: "openrig.sqlite" }, deps);

    const spawnMock = deps.spawn as ReturnType<typeof vi.fn>;
    const [cmd] = spawnMock.mock.calls[0]!;
    expect(cmd).toBe(process.execPath);
  });

  it("start: surfaces native module runtime mismatch inline when healthz never comes up", async () => {
    vi.useFakeTimers();
    const deps = mockDeps({
      isProcessAlive: vi.fn(() => false), // Crash diagnostics require observed process absence.
      fetch: vi.fn(async () => { throw new Error("connection refused"); }),
      readFile: vi.fn((p: string) => {
        if (p === LOG_FILE) {
          return [
            "Error: The module '/tmp/better_sqlite3.node'",
            "was compiled against a different Node.js version using",
            "NODE_MODULE_VERSION 127. This version of Node.js requires",
            "NODE_MODULE_VERSION 141. Please try re-compiling or re-installing",
            "the module (for instance, using `npm rebuild` or `npm install`).",
            "code: 'ERR_DLOPEN_FAILED'",
          ].join("\n");
        }
        return null;
      }),
    });

    const startPromise = startDaemon({ port: 7433 }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    const error = await startPromise;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/better-sqlite3|native module|node/i);
    expect(error.message).toContain(process.version);
    expect(error.message).toContain(process.execPath);
    vi.useRealTimers();
  });

  it("start: a damaged native binary reads as one that couldn't load when healthz never comes up, not as a Node mismatch", async () => {
    vi.useFakeTimers();
    const deps = mockDeps({
      isProcessAlive: vi.fn(() => false), // Crash diagnostics require observed process absence.
      fetch: vi.fn(async () => { throw new Error("connection refused"); }),
      readFile: vi.fn((p: string) => p === LOG_FILE
        ? ["Error: /tmp/better_sqlite3.node: invalid ELF header", "code: 'ERR_DLOPEN_FAILED'"].join("\n")
        : null),
    });

    const startPromise = startDaemon({ port: 7433 }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    const error = await startPromise;

    expect(error.message).toContain("better-sqlite3 could not load its native binary (damaged, or built for another system).");
    expect(error.message).toContain("Recent daemon log: Error: /tmp/better_sqlite3.node: invalid ELF header");
    expect(error.message).not.toContain("does not match the active Node runtime");
    vi.useRealTimers();
  });

  it("start: a native binary that needs a missing shared library reports the load error, not the loader's stack frame", async () => {
    vi.useFakeTimers();
    const deps = mockDeps({
      isProcessAlive: vi.fn(() => false), // Crash diagnostics require observed process absence.
      fetch: vi.fn(async () => { throw new Error("connection refused"); }),
      readFile: vi.fn((p: string) => p === LOG_FILE
        ? [
          // An earlier start's failure, still in the log's recent lines.
          "Error: listen EADDRINUSE: address already in use 127.0.0.1:7433",
          // The error line names the missing library, not the .node file; the first frame does name a .node loader.
          "Error: libstdc++.so.6: cannot open shared object file: No such file or directory",
          "at Module._extensions..node (node:internal/modules/cjs/loader:1921:18)",
          "at new Database (/opt/openrig/node_modules/better-sqlite3/lib/database.js:65:23)",
          "code: 'ERR_DLOPEN_FAILED'",
        ].join("\n")
        : null),
    });

    const startPromise = startDaemon({ port: 7433 }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    const error = await startPromise;

    expect(error.message).toContain("better-sqlite3 could not load its native binary (damaged, or built for another system).");
    expect(error.message).toContain("Recent daemon log: Error: libstdc++.so.6: cannot open shared object file: No such file or directory");
    expect(error.message).not.toContain("Module._extensions");
    vi.useRealTimers();
  });

  it("start: surfaces the recent daemon log line when startup crashes for another reason", async () => {
    vi.useFakeTimers();
    const deps = mockDeps({
      isProcessAlive: vi.fn(() => false), // Crash diagnostics require observed process absence.
      fetch: vi.fn(async () => { throw new Error("connection refused"); }),
      readFile: vi.fn((p: string) => {
        if (p === LOG_FILE) {
          return [
            "Booting daemon...",
            "Error: SQLite schema migration failed: disk full",
          ].join("\n");
        }
        return null;
      }),
    });

    const startPromise = startDaemon({ port: 7433 }, deps).catch((error) => error as Error);
    await vi.runAllTimersAsync();
    const error = await startPromise;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/disk full/i);
    vi.useRealTimers();
  });

  // Test 26: OPENRIG_URL set → getDaemonStatus bypasses daemon.json
  it("status: OPENRIG_URL set → probes URL directly, ignores daemon.json", async () => {
    const prev = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = "http://127.0.0.1:7455";
    try {
      const deps = mockDeps({
        exists: vi.fn(() => false),
        readFile: vi.fn(() => null),
        fetch: vi.fn(async () => ({ ok: true })),
      });

      const status = await getDaemonStatus(deps);
      expect(status.state).toBe("running");
      expect(status.port).toBe(7455);
      expect(status.healthy).toBe(true);
      // daemon.json was never read
      expect(deps.readFile).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env["OPENRIG_URL"];
      else process.env["OPENRIG_URL"] = prev;
    }
  });

  // Test 27: OPENRIG_URL set but unreachable → stopped
  it("status: OPENRIG_URL set but unreachable → stopped", async () => {
    const prev = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = "http://127.0.0.1:9999";
    try {
      const deps = mockDeps({
        exists: vi.fn(() => false),
        readFile: vi.fn(() => null),
        fetch: vi.fn(async () => { throw new Error("connection refused"); }),
      });

      const status = await getDaemonStatus(deps);
      expect(status.state).toBe("stopped");
    } finally {
      if (prev === undefined) delete process.env["OPENRIG_URL"];
      else process.env["OPENRIG_URL"] = prev;
    }
  });

  it("createIsProcessAlive treats zombie processes as dead", async () => {
    const { createIsProcessAlive } = await import("../src/commands/daemon.js");
    const isAlive = createIsProcessAlive({
      signalCheck: () => true,
      readProcessState: () => "Z",
    });

    expect(isAlive(123)).toBe(false);
  });

  it("createIsProcessAlive keeps non-zombie processes alive", async () => {
    const { createIsProcessAlive } = await import("../src/commands/daemon.js");
    const isAlive = createIsProcessAlive({
      signalCheck: () => true,
      readProcessState: () => "S",
    });

    expect(isAlive(123)).toBe(true);
  });

  it("readProcessState reads the ps state column on POSIX", async () => {
    const { readProcessState } = await import("../src/commands/daemon.js");
    const calls: Array<{ file: string; args: string[] }> = [];
    const state = readProcessState(123, "linux", (file, args) => {
      calls.push({ file, args });
      return "S\n";
    });

    expect(state).toBe("S\n");
    expect(calls).toEqual([{ file: "ps", args: ["-o", "state=", "-p", "123"] }]);
  });

  it("readProcessState returns null on POSIX when ps fails", async () => {
    const { readProcessState } = await import("../src/commands/daemon.js");
    const state = readProcessState(123, "darwin", () => {
      throw new Error("no such process");
    });

    expect(state).toBeNull();
  });

  it("readProcessState does not shell out to ps on Windows", async () => {
    const { readProcessState, createIsProcessAlive } = await import("../src/commands/daemon.js");
    const run = () => {
      throw new Error("ps must not run on win32");
    };

    expect(readProcessState(123, "win32", run)).toBe("R");
    const isAlive = createIsProcessAlive({
      signalCheck: () => true,
      readProcessState: (pid) => readProcessState(pid, "win32", run),
    });
    expect(isAlive(123)).toBe(true);
  });
});

describe("resolveDaemonPath", () => {
  // QA BLOCKING qitem-20260518054224 — the resolver previously preferred
  // the bundled (vendored) copy, so monorepo dev workflows ran a stale
  // packaged daemon when packages/cli/daemon hadn't been re-assembled
  // via scripts/build-package.sh. After the fix the resolver prefers
  // the monorepo source (packages/daemon) when present, ensuring
  // `node packages/cli/dist/bin-wrapper.js daemon start` always
  // launches the daemon source-of-truth in development.

  it("returns monorepo source path when packages/daemon/dist/index.js exists (DEV — both paths present)", () => {
    // Simulates a monorepo checkout: BOTH paths have dist/index.js
    // (vendored bundle assembled via scripts/build-package.sh + source
    // daemon built via @openrig/daemon). The resolver picks source.
    const exists = (p: string) => p.endsWith("daemon/dist/index.js");
    const result = resolveDaemonPath("/repo/packages/cli/dist", exists);
    expect(result).toBe(path.resolve("/repo/packages/cli/dist", "../../daemon"));
  });

  it("falls back to bundled path when only ../daemon/dist exists (NPM-INSTALL — single path)", () => {
    // Simulates `npm install -g @openrig/cli` layout:
    //   node_modules/@openrig/cli/{dist,daemon,ui}
    // Only ../daemon (sibling to cli/dist) exists; ../../daemon doesn't.
    const exists = (p: string) => {
      // monorepo path absent; bundled present
      if (p === path.resolve("/install/cli/dist", "../../daemon", "dist/index.js")) return false;
      if (p === path.resolve("/install/cli/dist", "../daemon", "dist/index.js")) return true;
      return false;
    };
    const result = resolveDaemonPath("/install/cli/dist", exists);
    expect(result).toBe(path.resolve("/install/cli/dist", "../daemon"));
  });

  it("returns the monorepo path even when nothing exists, so callers can surface a clear error", () => {
    const exists = () => false;
    const result = resolveDaemonPath("/repo/packages/cli/dist", exists);
    expect(result).toBe(path.resolve("/repo/packages/cli/dist", "../../daemon"));
  });
});

describe("startDaemon env sanitization", () => {
  it("startDaemon preserves the Codex config root while excluding transient CODEX runtime/session vars", async () => {
    // Pollute process.env temporarily
    const saved: Record<string, string | undefined> = {};
    const pollutants: Record<string, string> = {
      GHOSTTY_BIN_DIR: "/bad",
      TERM_PROGRAM: "ghostty",
      CMUX_WORKSPACE: "workspace:1",
      CMUX_PANEL_ID: "panel:7",
      CMUX_BUNDLED_CLI_PATH: "/Applications/cmux.app/Contents/Resources/bin/cmux",
      CODEX_HOME: "/Users/tester/.codex-custom",
      CODEX_CI: "1",
      CODEX_THREAD_ID: "thread-123",
      COMMAND_MODE: "unix2003",
      __CFBundleIdentifier: "com.test",
    };
    for (const [k, v] of Object.entries(pollutants)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }

    try {
      const deps = startableDeps();
      await startDaemon({ port: 7433, host: "127.0.0.1", db: "/tmp/test.db" }, deps);

      const spawnCall = (deps.spawn as ReturnType<typeof vi.fn>).mock.calls[0];
      const spawnEnv = spawnCall![2].env as Record<string, string>;

      // Scrubbed vars must NOT be in spawn env
      expect(spawnEnv["GHOSTTY_BIN_DIR"]).toBeUndefined();
      expect(spawnEnv["TERM_PROGRAM"]).toBeUndefined();
      expect(spawnEnv["CMUX_WORKSPACE"]).toBeUndefined();
      expect(spawnEnv["CODEX_CI"]).toBeUndefined();
      expect(spawnEnv["CODEX_THREAD_ID"]).toBeUndefined();
      expect(spawnEnv["COMMAND_MODE"]).toBeUndefined();
      expect(spawnEnv["__CFBundleIdentifier"]).toBeUndefined();

      // cmux context needed for workspace-bound commands should survive
      expect(spawnEnv["CMUX_PANEL_ID"]).toBe("panel:7");
      expect(spawnEnv["CMUX_BUNDLED_CLI_PATH"]).toBe("/Applications/cmux.app/Contents/Resources/bin/cmux");

      // Core vars must be present
      expect(spawnEnv["HOME"]).toBeDefined();
      // CODEX_HOME is topology/config-root state consumed by the daemon; unlike
      // every other CODEX_* runtime/auth/session value, it must cross this boundary.
      expect(spawnEnv["CODEX_HOME"]).toBe("/Users/tester/.codex-custom");
      expect(spawnEnv["OPENRIG_PORT"]).toBe("7433");
    } finally {
      // Restore process.env
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("buildDaemonEnv", () => {
  it("tells the child this launcher publishes daemon.json, so the daemon doesn't publish its own (#4101)", () => {
    expect(buildDaemonEnv({}, { port: 7433, db: "/tmp/test.db" })["OPENRIG_DAEMON_STATE_BY_LAUNCHER"]).toBe("1");
  });

  it("preserves only CODEX_HOME because it is topology/config-root state", () => {
    const result = buildDaemonEnv({
      CODEX_HOME: "/Users/tester/.codex-custom",
      CODEX_CI: "1",
      CODEX_THREAD_ID: "thread-123",
      CODEX_SESSION_ID: "session-456",
      CODEX_AUTH_TOKEN: "transient-auth",
    }, { port: 7433, db: "/tmp/test.db" });

    expect(result["CODEX_HOME"]).toBe("/Users/tester/.codex-custom");
    expect(result["CODEX_CI"]).toBeUndefined();
    expect(result["CODEX_THREAD_ID"]).toBeUndefined();
    expect(result["CODEX_SESSION_ID"]).toBeUndefined();
    expect(result["CODEX_AUTH_TOKEN"]).toBeUndefined();
  });

  it("strips terminal/GUI vars and preserves core vars", () => {
    const baseEnv: Record<string, string> = {
      HOME: "/Users/tester",
      PATH: "/opt/homebrew/bin:/usr/bin:/bin",
      USER: "tester",
      SHELL: "/bin/zsh",
      COLORTERM: "truecolor",
      COMMAND_MODE: "unix2003",
      CODEX_CI: "1",
      CODEX_THREAD_ID: "thread-123",
      GHOSTTY_BIN_DIR: "/Applications/Ghostty.app/bin",
      GHOSTTY_RESOURCES_DIR: "/Applications/Ghostty.app/resources",
      GHOSTTY_SHELL_FEATURES: "cursor,title",
      TERM_PROGRAM: "ghostty",
      TERM_PROGRAM_VERSION: "1.0",
      TERMINFO: "/Applications/Ghostty.app/terminfo",
      XPC_FLAGS: "0x0",
      XPC_SERVICE_NAME: "0",
      __CFBundleIdentifier: "com.cmuxterm.app",
      __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
      CMUX_BUNDLE_ID: "com.cmuxterm.app",
      CMUX_BUNDLED_CLI_PATH: "/Applications/cmux.app/Contents/Resources/bin/cmux",
      CMUX_PANEL_ID: "panel:1",
      CMUX_SOCKET_PATH: "/tmp/cmux.sock",
      CMUX_TAB_ID: "tab:1",
      CMUX_WORKSPACE: "workspace:1",
      CMUX_WORKSPACE_ID: "workspace:1",
      CMUX_SURFACE_ID: "surface:3",
      LANG: "en_US.UTF-8",
    };

    const result = buildDaemonEnv(baseEnv, { port: 7433, host: "127.0.0.1", db: "/tmp/test.db" });

    // Core vars preserved
    expect(result["HOME"]).toBe("/Users/tester");
    expect(result["PATH"]).toBe("/opt/homebrew/bin:/usr/bin:/bin");
    expect(result["USER"]).toBe("tester");
    expect(result["SHELL"]).toBe("/bin/zsh");
    expect(result["LANG"]).toBe("en_US.UTF-8");

    // OPENRIG_* set from opts
    expect(result["OPENRIG_PORT"]).toBe("7433");
    expect(result["OPENRIG_HOST"]).toBe("127.0.0.1");
    expect(result["OPENRIG_DB"]).toBe("/tmp/test.db");

    // Scrubbed vars absent
    expect(result["COLORTERM"]).toBeUndefined();
    expect(result["COMMAND_MODE"]).toBeUndefined();
    expect(result["CODEX_CI"]).toBeUndefined();
    expect(result["CODEX_THREAD_ID"]).toBeUndefined();
    expect(result["GHOSTTY_BIN_DIR"]).toBeUndefined();
    expect(result["GHOSTTY_RESOURCES_DIR"]).toBeUndefined();
    expect(result["GHOSTTY_SHELL_FEATURES"]).toBeUndefined();
    expect(result["TERM_PROGRAM"]).toBeUndefined();
    expect(result["TERM_PROGRAM_VERSION"]).toBeUndefined();
    expect(result["TERMINFO"]).toBeUndefined();
    expect(result["XPC_FLAGS"]).toBeUndefined();
    expect(result["XPC_SERVICE_NAME"]).toBeUndefined();
    expect(result["__CFBundleIdentifier"]).toBeUndefined();
    expect(result["__CF_USER_TEXT_ENCODING"]).toBeUndefined();
    expect(result["CMUX_SOCKET_PATH"]).toBeUndefined();
    expect(result["CMUX_WORKSPACE"]).toBeUndefined();
    expect(result["CMUX_SURFACE_ID"]).toBeUndefined();

    // cmux context needed for workspace-bound commands is preserved
    expect(result["CMUX_BUNDLE_ID"]).toBe("com.cmuxterm.app");
    expect(result["CMUX_BUNDLED_CLI_PATH"]).toBe("/Applications/cmux.app/Contents/Resources/bin/cmux");
    expect(result["CMUX_PANEL_ID"]).toBe("panel:1");
    expect(result["CMUX_TAB_ID"]).toBe("tab:1");
    expect(result["CMUX_WORKSPACE_ID"]).toBe("workspace:1");
  });

  it("never starts the daemon with the herdr-core terminal it is run from, while keeping HC_SESSION and HC_SOCKET", () => {
    const result = buildDaemonEnv(
      {
        HOME: "/srv/tester",
        PATH: "/usr/bin",
        HC_SCOPE: "s-7",
        HC_TERMINAL_ID: "t7",
        HC_TERMINAL_SOCKET: "/run/hc.sock",
        HC_SESSION: "work",
        HC_SOCKET: "/run/hc/work.sock",
      },
      { port: 7433, host: "127.0.0.1", db: "/tmp/test.db" },
    );
    expect([result["HC_SCOPE"], result["HC_TERMINAL_ID"], result["HC_TERMINAL_SOCKET"]]).toEqual([undefined, undefined, undefined]);
    expect([result["HC_SESSION"], result["HC_SOCKET"]]).toEqual(["work", "/run/hc/work.sock"]);
    expect(result["HOME"]).toBe("/srv/tester");
  });

  it("keeps explicit core selection and an operator's own HC_* when no terminal scope is present", () => {
    const result = buildDaemonEnv(
      { HOME: "/srv/tester", PATH: "/usr/bin", HC_SESSION: "work", HC_SOCKET: "/run/hc/work.sock" },
      { port: 7433, host: "127.0.0.1", db: "/tmp/test.db" },
    );
    expect([result["HC_SESSION"], result["HC_SOCKET"]]).toEqual(["work", "/run/hc/work.sock"]);
    expect(result["HC_SCOPE"]).toBeUndefined();
  });

  it("explicit opts override inherited OPENRIG_* from base env", () => {
    const baseEnv: Record<string, string> = {
      HOME: "/Users/tester",
      PATH: "/usr/bin",
      OPENRIG_PORT: "9999",
      OPENRIG_DB: "/old/path.db",
    };

    const result = buildDaemonEnv(baseEnv, { port: 7433, host: "127.0.0.1", db: "/new/path.db" });

    expect(result["OPENRIG_PORT"]).toBe("7433");
    expect(result["OPENRIG_DB"]).toBe("/new/path.db");
  });

  // bug-fix slice auth-bearer-tailscale-trust forward-fix:
  // Default-product-launch must NOT export OPENRIG_HOST so daemon's
  // index.ts falls through to the loopback+tailscale multi-bind path.
  describe("auth-bearer-tailscale-trust: explicit-vs-default host signal", () => {
    it("omits OPENRIG_HOST when opts.host is undefined (default-product-launch)", () => {
      const baseEnv: Record<string, string> = { HOME: "/Users/tester", PATH: "/usr/bin" };
      const result = buildDaemonEnv(baseEnv, {
        port: 7433,
        db: "/tmp/test.db",
        // host intentionally omitted — operator never set it (default path)
      });
      expect(result["OPENRIG_HOST"]).toBeUndefined();
      // port + db still flow through
      expect(result["OPENRIG_PORT"]).toBe("7433");
      expect(result["OPENRIG_DB"]).toBe("/tmp/test.db");
    });

    it("sets OPENRIG_HOST when opts.host is explicit (user opt-in)", () => {
      const baseEnv: Record<string, string> = { HOME: "/Users/tester", PATH: "/usr/bin" };
      const result = buildDaemonEnv(baseEnv, {
        port: 7433,
        host: "0.0.0.0",
        db: "/tmp/test.db",
      });
      expect(result["OPENRIG_HOST"]).toBe("0.0.0.0");
    });

    it("S20: inherited OPENRIG_HOST is SCRUBBED — the shell-env-wins premise died (routing env is byte-indistinguishable from opt-in; operator baton qitem-20260827070400). Opt-in rides OPENRIG_BIND_HOST", () => {
      // The old pin encoded the dead-premise design this slice re-grounds: an
      // inherited OPENRIG_HOST was treated as operator opt-in, and a managed
      // environment's injected routing value silently became single-bind policy
      // (the parent lost its Tailscale listener). The dedicated surface carries
      // the same opt-in unambiguously:
      const baseEnv: Record<string, string> = {
        HOME: "/Users/tester",
        PATH: "/usr/bin",
        OPENRIG_HOST: "0.0.0.0",
      };
      const scrubbed = buildDaemonEnv(baseEnv, { port: 7433, db: "/tmp/test.db" });
      expect(scrubbed["OPENRIG_HOST"]).toBeUndefined();
      const optedIn = buildDaemonEnv({ ...baseEnv, OPENRIG_BIND_HOST: "0.0.0.0" }, { port: 7433, db: "/tmp/test.db" });
      expect(optedIn["OPENRIG_BIND_HOST"]).toBe("0.0.0.0"); // the dedicated channel still wins
    });
  });

  // Slice 22 founder-walk-vm-populated-env forward-fix #1: the slice
  // intentionally drops a `--openrig-home` CLI flag in favor of using
  // the process-env-pattern (each `rig` invocation gets its own
  // OPENRIG_HOME via the shell). The slice's "fully isolated state"
  // claim depends on the env contract being honored at module load
  // time — specifically that getOpenRigHome() returns the current
  // env value (not a hardcoded default) and that getDefaultOpenRigPath
  // threads it into derived paths. The module-level constants
  // (OPENRIG_DIR / STATE_FILE / LOG_FILE) are a single snapshot of
  // these functions at load.
  //
  // These regression tests prove the function contract with distinct-
  // value discriminators per banked feedback_poc_regression_must_discriminate.
  describe("slice 22: OPENRIG_HOME env contract for per-process state isolation", () => {
    it("getOpenRigHome respects process.env.OPENRIG_HOME (distinct values yield distinct paths)", async () => {
      const { getOpenRigHome } = await import("../src/openrig-compat.js");
      const saved = process.env["OPENRIG_HOME"];
      try {
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-blank";
        const blank = getOpenRigHome();
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-populated";
        const populated = getOpenRigHome();
        expect(blank).toBe("/Users/example/.openrig-blank");
        expect(populated).toBe("/Users/example/.openrig-populated");
        expect(blank).not.toBe(populated);
      } finally {
        if (saved === undefined) delete process.env["OPENRIG_HOME"];
        else process.env["OPENRIG_HOME"] = saved;
      }
    });

    it("getDefaultOpenRigPath threads env-resolved OPENRIG_HOME into derived paths (daemon.json + log)", async () => {
      const { getDefaultOpenRigPath } = await import("../src/openrig-compat.js");
      const saved = process.env["OPENRIG_HOME"];
      try {
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-blank";
        const blankState = getDefaultOpenRigPath("daemon.json");
        const blankLog = getDefaultOpenRigPath("daemon.log");
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-populated";
        const populatedState = getDefaultOpenRigPath("daemon.json");
        const populatedLog = getDefaultOpenRigPath("daemon.log");
        expect(blankState).toBe("/Users/example/.openrig-blank/daemon.json");
        expect(populatedState).toBe("/Users/example/.openrig-populated/daemon.json");
        expect(blankLog).toBe("/Users/example/.openrig-blank/daemon.log");
        expect(populatedLog).toBe("/Users/example/.openrig-populated/daemon.log");
        expect(blankState).not.toBe(populatedState);
        expect(blankLog).not.toBe(populatedLog);
      } finally {
        if (saved === undefined) delete process.env["OPENRIG_HOME"];
        else process.env["OPENRIG_HOME"] = saved;
      }
    });

    it("empty OPENRIG_HOME falls back to homedir default (not the literal empty string)", async () => {
      const { getOpenRigHome } = await import("../src/openrig-compat.js");
      const { homedir } = await import("node:os");
      const saved = process.env["OPENRIG_HOME"];
      try {
        process.env["OPENRIG_HOME"] = "";
        const result = getOpenRigHome();
        expect(result).toBe(`${homedir()}/.openrig`);
      } finally {
        if (saved === undefined) delete process.env["OPENRIG_HOME"];
        else process.env["OPENRIG_HOME"] = saved;
      }
    });

    // FF2 regression test (per qitem-20260511115845-ee9a4775): the
    // prior 3 tests verify the openrig-compat function contract but
    // do NOT prove daemon-lifecycle's module-level OPENRIG_DIR /
    // STATE_FILE / LOG_FILE constants pick up OPENRIG_HOME at import
    // time. Future code could hardcode "~/.openrig" in
    // daemon-lifecycle.ts:66-69 and the prior tests would still pass.
    //
    // This test imports daemon-lifecycle FRESH twice via
    // vi.resetModules + dynamic import, with distinct OPENRIG_HOME
    // values per import. Discriminator-distinct paths (per banked
    // feedback_poc_regression_must_discriminate) prove each module
    // load reflects the env that was set at that moment. Will fail
    // if a future contributor hardcodes a literal path or otherwise
    // bypasses openrig-compat helpers at module level.
    it("daemon-lifecycle module-level constants reflect OPENRIG_HOME at import time (slice 22 FF2)", async () => {
      const saved = process.env["OPENRIG_HOME"];
      try {
        // First import — OPENRIG_HOME = blank-slate value
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-vm-blank-fresh";
        vi.resetModules();
        const blank = await import("../src/daemon-lifecycle.js");

        // Second import — OPENRIG_HOME = populated value (distinct dir;
        // not equal, not a symlink prefix). vi.resetModules clears the
        // module cache so the second import re-evaluates module-level
        // constants under the new env.
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-vm-populated-fresh";
        vi.resetModules();
        const populated = await import("../src/daemon-lifecycle.js");

        // OPENRIG_DIR — direct snapshot of getOpenRigHome() at module load
        expect(blank.OPENRIG_DIR).toBe("/Users/example/.openrig-vm-blank-fresh");
        expect(populated.OPENRIG_DIR).toBe("/Users/example/.openrig-vm-populated-fresh");
        expect(blank.OPENRIG_DIR).not.toBe(populated.OPENRIG_DIR);

        // STATE_FILE / LOG_FILE — derived as path.join(OPENRIG_DIR, "daemon.{json,log}")
        expect(blank.STATE_FILE).toBe("/Users/example/.openrig-vm-blank-fresh/daemon.json");
        expect(populated.STATE_FILE).toBe("/Users/example/.openrig-vm-populated-fresh/daemon.json");
        expect(blank.STATE_FILE).not.toBe(populated.STATE_FILE);

        expect(blank.LOG_FILE).toBe("/Users/example/.openrig-vm-blank-fresh/daemon.log");
        expect(populated.LOG_FILE).toBe("/Users/example/.openrig-vm-populated-fresh/daemon.log");
        expect(blank.LOG_FILE).not.toBe(populated.LOG_FILE);
      } finally {
        if (saved === undefined) delete process.env["OPENRIG_HOME"];
        else process.env["OPENRIG_HOME"] = saved;
        // Re-reset modules so subsequent tests (and the file-top
        // import of daemon-lifecycle at line 4-19) aren't holding
        // stale references to a module instance bound to a temp env.
        vi.resetModules();
      }
    });
  });

  describe("V1 pre-release CLI/daemon Item 1 — transcript rotation tunables projection", () => {
    it("projects transcriptsLines + transcriptsPollIntervalSeconds into OPENRIG_* env vars when provided", () => {
      const baseEnv: Record<string, string> = { HOME: "/Users/tester", PATH: "/usr/bin" };
      const result = buildDaemonEnv(baseEnv, {
        port: 7433,
        host: "127.0.0.1",
        db: "/tmp/test.db",
        transcriptsLines: 500,
        transcriptsPollIntervalSeconds: 5,
      });
      expect(result["OPENRIG_TRANSCRIPTS_LINES"]).toBe("500");
      expect(result["OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS"]).toBe("5");
    });

    it("omits the transcript rotation env vars when the opts are undefined so the rotation hook falls back to its own defaults", () => {
      const baseEnv: Record<string, string> = { HOME: "/Users/tester", PATH: "/usr/bin" };
      const result = buildDaemonEnv(baseEnv, {
        port: 7433,
        host: "127.0.0.1",
        db: "/tmp/test.db",
      });
      expect(result["OPENRIG_TRANSCRIPTS_LINES"]).toBeUndefined();
      expect(result["OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS"]).toBeUndefined();
    });

    it("scrubs inherited OPENRIG_TRANSCRIPTS_* from the base env when opts override is set, so the daemon honors the file-stored ConfigStore value", () => {
      const baseEnv: Record<string, string> = {
        HOME: "/Users/tester",
        PATH: "/usr/bin",
        OPENRIG_TRANSCRIPTS_LINES: "9999",
        OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS: "60",
      };
      const result = buildDaemonEnv(baseEnv, {
        port: 7433,
        host: "127.0.0.1",
        db: "/tmp/test.db",
        transcriptsLines: 500,
        transcriptsPollIntervalSeconds: 5,
      });
      expect(result["OPENRIG_TRANSCRIPTS_LINES"]).toBe("500");
      expect(result["OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS"]).toBe("5");
    });
  });
});

describe("ensureWorkspaceScaffold", () => {
  it("does not overwrite existing workspace files", async () => {
    const existing = new Set<string>([
      "/tmp/ws",
      path.join("/tmp/ws", "SPEC.md"),
      path.join("/tmp/ws", "missions", "operator-note.md"),
    ]);
    const deps = mockDeps({
      exists: vi.fn((p: string) => existing.has(p)),
      mkdirp: vi.fn((p: string) => { existing.add(p); }),
      writeFile: vi.fn(),
    });

    const result = await ensureWorkspaceScaffold("/tmp/ws", deps);

    expect(result.rootCreated).toBe(false);
    expect(result.files.find((f) => f.relPath === "SPEC.md")?.skipped).toBe("exists");
    expect(deps.writeFile).not.toHaveBeenCalledWith(
      path.join("/tmp/ws", "SPEC.md"),
      expect.any(String),
    );
    expect(existing).toContain(path.join("/tmp/ws", "missions", "operator-note.md"));
  });
});

// OPR.0.3.3.04.2 (AC-4): the ONE shared daemon-not-running honest error used by
// the daemon-dependent journey verbs (bootstrap/discover/workspace/workflow).
describe("daemonNotRunningError / printDaemonNotRunning (AC-4 shared honest error)", () => {
  it("daemonNotRunningError is the 3-part fact/consequence/action shape pointing to rig up / rig daemon start", () => {
    const err = daemonNotRunningError();
    expect(err.fact).toContain("Daemon not running");
    expect(err.consequence).toContain("needs a running daemon");
    expect(err.action).toContain("rig up");
    expect(err.action).toContain("rig daemon start");
  });

  it("printDaemonNotRunning (human) emits all three parts on stderr and sets exit code 1", () => {
    const lines: string[] = [];
    const origErr = console.error;
    const origExit = process.exitCode;
    console.error = (...a: unknown[]) => { lines.push(a.join(" ")); };
    process.exitCode = undefined;
    try {
      printDaemonNotRunning();
    } finally {
      console.error = origErr;
    }
    const exit = process.exitCode;
    process.exitCode = origExit;
    const out = lines.join("\n");
    expect(out).toContain("Daemon not running");
    expect(out).toContain("needs a running daemon");
    expect(out).toContain("rig up");
    expect(exit).toBe(1);
  });

  it("printDaemonNotRunning({ json: true }) emits the { error: { fact, consequence, action } } envelope", () => {
    const lines: string[] = [];
    const origLog = console.log;
    const origExit = process.exitCode;
    console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    process.exitCode = undefined;
    try {
      printDaemonNotRunning({ json: true });
    } finally {
      console.log = origLog;
    }
    process.exitCode = origExit;
    const parsed = JSON.parse(lines.join("")) as { error: { fact: string; consequence: string; action: string } };
    expect(parsed.error.fact).toContain("Daemon not running");
    expect(parsed.error.consequence).toContain("needs a running daemon");
    expect(parsed.error.action).toContain("rig up");
  });

  // ===================================================================
  // SLICE-05 item-4 (D4) — daemon-status false-negative RED.
  // getDaemonStatus' stateless (no daemon.json) branch returns "stopped" on ANY
  // /healthz throw, conflating a probe TIMEOUT (daemon reachable but slow /healthz,
  // e.g. answers in 400ms > the 250ms status probe) with genuine-down. Runtime repro
  // (REPRO-D4a): a delayed-/healthz shim makes candidate `rig status` say "Daemon not
  // running" while /api serves. RED pins the honest outcome (a slow-but-ANSWERING probe
  // must not be "stopped"); fix-agnostic (widened budget OR timeout-vs-conn-error).
  // Genuine-down (connection error) stays "stopped" (control preserved).
  // ===================================================================
  it("Slice-05 D4 RED: a slow-but-answering /healthz on the no-daemon.json branch must NOT report stopped", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_URL"]; // force the no-state (config) branch, not the OPENRIG_URL branch
    vi.useFakeTimers();
    try {
      const deps = mockDeps({
        exists: vi.fn(() => false), // no daemon.json -> stateless branch
        // /healthz ANSWERS 200, but after 400ms — past the 250ms probe, within a sane budget.
        fetch: vi.fn(() => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 400))),
      });
      const statusPromise = getDaemonStatus(deps);
      await vi.runAllTimersAsync();
      const status = await statusPromise;
      expect(status.state).not.toBe("stopped"); // <-- RED: currently "stopped" (timeout conflated with down)
    } finally {
      vi.useRealTimers();
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
    }
  });

  it("Slice-05 D4 preserve (GREEN): genuine-down (connection error, no daemon.json) still reports stopped", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_URL"];
    try {
      const deps = mockDeps({
        exists: vi.fn(() => false),
        sleep: async () => {},
        fetch: vi.fn(async () => { throw new Error("ECONNREFUSED"); }), // connection refused = confirmed down
      });
      const status = await getDaemonStatus(deps);
      expect(status.state).toBe("stopped");
    } finally {
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
    }
  });

  // The OTHER independent stateless catch->stopped branch: OPENRIG_URL set (the
  // firsthand D4a repro path). Same false-negative: a slow-but-answering /healthz
  // there is also reported stopped.
  it("Slice-05 D4 RED (OPENRIG_URL branch): a slow-but-answering /healthz must NOT report stopped", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = "http://127.0.0.1:9999"; // force the OPENRIG_URL branch
    vi.useFakeTimers();
    try {
      const deps = mockDeps({
        fetch: vi.fn(() => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 400))), // answers > 250ms probe
      });
      const statusPromise = getDaemonStatus(deps);
      await vi.runAllTimersAsync();
      const status = await statusPromise;
      expect(status.state).not.toBe("stopped"); // <-- RED: currently "stopped" (OPENRIG_URL branch catch)
    } finally {
      vi.useRealTimers();
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
      else delete process.env["OPENRIG_URL"];
    }
  });

  it("Slice-05 D4 preserve (GREEN, OPENRIG_URL branch): genuine-down (connection error) still reports stopped", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = "http://127.0.0.1:9999";
    try {
      const deps = mockDeps({ sleep: async () => {}, fetch: vi.fn(async () => { throw new Error("ECONNREFUSED"); }) });
      const status = await getDaemonStatus(deps);
      expect(status.state).toBe("stopped");
    } finally {
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
      else delete process.env["OPENRIG_URL"];
    }
  });
});

// ===================================================================
// T2 — `rig daemon status` during a pending start. A start reserves the home with
// daemon-start.lock (JSON lines: {launcherPid, startedAt}, then {childPid}) before it
// spawns, and the listener is not up yet. A refused probe under a LIVE reservation is a
// launch in progress, not "stopped". Reservations with only dead PIDs, no reservation,
// or an unreadable reservation keep the stopped verdict.
// Fixture home: a real temp dir; exists/readFile reach the disk only under that dir, so
// the developer's own ~/.openrig state is never read.
// ===================================================================
describe("T2 — start-pending status (daemon-start.lock)", () => {
  const LAUNCHER_PID = 4242;
  const CHILD_PID = 5151;
  const STARTED_AT = "2026-11-01T00:00:00.000Z";
  let home: string;
  let savedUrl: string | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "t2-start-pending-"));
    savedUrl = process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_URL"]; // force the no-state config branch
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
  });

  function pendingDeps(opts: { lock?: string; alive: number[]; liveness?: "unknown"; refusal?: Error }): LifecycleDeps {
    const underHome = (p: string) => p.startsWith(home + path.sep) && fs.existsSync(p);
    if (opts.lock !== undefined) fs.writeFileSync(path.join(home, "daemon-start.lock"), opts.lock);
    return mockDeps({
      homeDir: home,
      exists: vi.fn((p: string) => underHome(p)),
      readFile: vi.fn((p: string) => (underHome(p) ? fs.readFileSync(p, "utf8") : null)),
      isProcessAlive: vi.fn((pid: number) => opts.alive.includes(pid)),
      processLiveness: opts.liveness
        ? vi.fn((pid: number) => (opts.alive.includes(pid) ? "unknown" : "dead"))
        : undefined,
      sleep: async () => {},
      fetch: vi.fn(async () => { throw opts.refusal ?? new Error("ECONNREFUSED"); }), // listener refused
    });
  }

  it("T2 RED: refused listener + live launcher reservation -> unverified with a start-pending record (not stopped)", async () => {
    const deps = pendingDeps({ lock: `{"launcherPid":${LAUNCHER_PID},"startedAt":"${STARTED_AT}"}\n`, alive: [LAUNCHER_PID] });
    const status = await getDaemonStatus(deps, {});
    expect(status.state).toBe("unverified"); // <-- RED: currently "stopped"
    expect(status.startPending).toEqual({ pid: LAUNCHER_PID, since: STARTED_AT });
  });

  it("T2 RED: launcher dead but recorded child alive -> still start-pending, naming the live child", async () => {
    const lock = `{"launcherPid":${LAUNCHER_PID},"startedAt":"${STARTED_AT}"}\n{"childPid":${CHILD_PID}}\n`;
    const deps = pendingDeps({ lock, alive: [CHILD_PID] });
    const status = await getDaemonStatus(deps, {});
    expect(status.state).toBe("unverified"); // <-- RED: currently "stopped"
    expect(status.startPending).toEqual({ pid: CHILD_PID, since: STARTED_AT });
  });

  it("T2 RED: a live reservation pid whose liveness is 'unknown' (cannot signal) still counts as pending", async () => {
    const deps = pendingDeps({ lock: `{"launcherPid":${LAUNCHER_PID},"startedAt":"${STARTED_AT}"}\n`, alive: [LAUNCHER_PID], liveness: "unknown" });
    const status = await getDaemonStatus(deps, {});
    expect(status.state).toBe("unverified"); // <-- RED: currently "stopped"
    expect(status.startPending?.pid).toBe(LAUNCHER_PID);
  });

  it("T2 RED (CLI): `rig daemon status` prints the start-pending line during a refused pending start", async () => {
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");
    const deps = pendingDeps({ lock: `{"launcherPid":${LAUNCHER_PID},"startedAt":"${STARTED_AT}"}\n`, alive: [LAUNCHER_PID] });
    const program = new Command();
    program.addCommand(daemonCommand(deps));
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await program.parseAsync(["node", "rig", "daemon", "status"]);
    } finally {
      console.log = origLog;
    }
    expect(logs).toContain(`Daemon starting: launch reserved by pid ${LAUNCHER_PID} since ${STARTED_AT}; not listening yet`); // <-- RED: no such line
    expect(logs.join("\n")).not.toContain("Daemon stopped");
  });

  it("T2 preserve (GREEN): refused listener + reservation whose pids are all dead -> stopped, unchanged", async () => {
    const deps = pendingDeps({ lock: `{"launcherPid":${LAUNCHER_PID},"startedAt":"${STARTED_AT}"}\n{"childPid":${CHILD_PID}}\n`, alive: [] });
    const status = await getDaemonStatus(deps, {});
    expect(status.state).toBe("stopped");
    expect(status.startPending).toBeUndefined();
  });

  it("T2 preserve (GREEN): refused listener + no reservation file -> stopped, unchanged", async () => {
    const deps = pendingDeps({ alive: [LAUNCHER_PID] });
    const status = await getDaemonStatus(deps, {});
    expect(status.state).toBe("stopped");
    expect(status.startPending).toBeUndefined();
  });

  it("T2 preserve (GREEN): unreadable reservation (no parseable pid) -> stopped, unchanged", async () => {
    const deps = pendingDeps({ lock: "not-json\n", alive: [LAUNCHER_PID] });
    const status = await getDaemonStatus(deps, {});
    expect(status.state).toBe("stopped");
    expect(status.startPending).toBeUndefined();
  });

  // A guarded command must not send its request into a refusing port while a start is pending: it stops with
  // guidance, as it did when this read "stopped". Node's fetch carries the refusal as cause.code; a refusal named
  // only in the message is the other shape the probe already reads as refused.
  const LIVE_LOCK = `{"launcherPid":${LAUNCHER_PID},"startedAt":"${STARTED_AT}"}\n`;
  const refusals: Array<[string, Error | undefined]> = [
    ["cause.code ECONNREFUSED", Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })],
    ["a refusal named in the message", undefined],
  ];
  it.each(refusals)("a guarded command stops with the starting guidance under a live reservation (%s)", async (_shape, refusal) => {
    const status = await getDaemonStatus(pendingDeps({ lock: LIVE_LOCK, alive: [LAUNCHER_PID], refusal }), {});
    if (refusal) expect(status.probeErrorCode).toBe("ECONNREFUSED");
    const errors: string[] = [];
    const origError = console.error;
    const origExit = process.exitCode;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    try {
      expect(daemonStatusGuard(status)).toBe(false);
    } finally {
      console.error = origError;
      process.exitCode = origExit;
    }
    expect(errors[0]).toBe(`Error: Daemon is starting (launch reserved by pid ${LAUNCHER_PID} since ${STARTED_AT}); it isn't listening yet.`);
    expect(errors.join("\n")).toContain("Wait, then re-check with 'rig daemon status'.");
  });

  it("`rig daemon status` during a pending start doesn't call the refused probe inconclusive", async () => {
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");
    const program = new Command();
    program.addCommand(daemonCommand(pendingDeps({ lock: LIVE_LOCK, alive: [LAUNCHER_PID] })));
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await program.parseAsync(["node", "rig", "daemon", "status"]);
    } finally {
      console.log = origLog;
    }
    expect(logs[0]).toBe(`Daemon starting: launch reserved by pid ${LAUNCHER_PID} since ${STARTED_AT}; not listening yet`);
    expect(logs.join("\n")).not.toMatch(/timed out or was inconclusive/);
  });
});

// ===================================================================
// #3315 — stop with no recorded state: the child an unfinished start left running
// (StartupChildPendingError keeps daemon-start.lock with its child record) is stopped only after the
// reservation is confirmed to still name it. Fixture home: a real temp dir as in T2; every pid is
// fictional, kill is a vi.fn and liveness is simulated, so no real process is ever signalled.
// ===================================================================
describe("#3315 — stop: unpublished start-reservation child", () => {
  const LAUNCHER = 4242;
  const CHILD = 5151;
  const STARTED_AT = "2026-11-01T00:00:00.400Z";
  const ENDPOINT = "http://127.0.0.1:7433";
  const NOW = new Date("2026-11-01T00:05:00.000Z");
  let home: string;
  let savedUrl: string | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stop-reserved-child-"));
    savedUrl = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = ENDPOINT; // the checked endpoint, independent of any local config
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
    if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
    else delete process.env["OPENRIG_URL"];
  });

  const lockFile = () => path.join(home, "daemon-start.lock");
  const header = (extra: Record<string, unknown> = { bootId: "boot-A" }) =>
    JSON.stringify({ launcherPid: LAUNCHER, startedAt: STARTED_AT, ...extra }) + "\n";
  const childRecord = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ childPid: CHILD, startToken: "linux:777", pidNamespace: "host", host: "127.0.0.1", port: 7433, ...extra }) + "\n";
  const validLock = () => header() + childRecord();

  function reservedDeps(opts: {
    lock?: string | null;
    alive?: number[];
    liveness?: Record<number, "alive" | "dead" | "unknown">;
    bootId?: string;
    token?: string | null;
    pidNamespace?: string | null;
    /** Before the signal: the listener's answer; default, it hangs (the wedge). After it: refused. */
    probe?: (init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; json?: () => Promise<unknown> }>;
    exits?: boolean;
    /** The receipt the child writes as it exits, made at signal time; null = none. */
    receipt?: ((pid: number) => string) | null;
    unreadableState?: boolean;
  } = {}): LifecycleDeps {
    const lock = opts.lock === undefined ? validLock() : opts.lock;
    if (lock !== null) fs.writeFileSync(lockFile(), lock);
    const alive = new Set(opts.alive ?? [CHILD]);
    let signalled = false;
    const underHome = (p: string) => p.startsWith(home + path.sep) && fs.existsSync(p);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    return mockDeps({
      homeDir: home,
      exists: vi.fn((p: string) => (opts.unreadableState && p === STATE_FILE) || underHome(p)),
      readFile: vi.fn((p: string) => {
        if (opts.unreadableState && p === STATE_FILE) return "{not json";
        return underHome(p) ? fs.readFileSync(p, "utf8") : null;
      }),
      isProcessAlive: vi.fn((pid: number) => alive.has(pid)),
      processLiveness: vi.fn((pid: number) => opts.liveness?.[pid] ?? (alive.has(pid) ? "alive" : "dead")),
      bootId: () => opts.bootId ?? "boot-A",
      processStartToken: vi.fn((pid: number) =>
        pid === CHILD && opts.token !== null ? opts.token ?? "linux:777" : undefined),
      pidNamespace: () => (opts.pidNamespace === null ? undefined : opts.pidNamespace ?? "host"),
      releaseStartReservation: vi.fn(archiveSpentReservation),
      retainStartReservation: vi.fn(markReservationRetained),
      sleep: async () => {},
      kill: vi.fn((pid: number) => {
        signalled = true;
        if (opts.exits !== false) {
          alive.delete(pid);
          if (opts.receipt !== null) fs.writeFileSync(path.join(home, "daemon-shutdown.json"), (opts.receipt ?? cleanReceipt)(pid));
        }
        return true;
      }),
      fetch: vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => {
        if (signalled) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        return opts.probe ? opts.probe(init) : neverFetch();
      }),
    });
  }

  async function stop(deps: LifecycleDeps): Promise<"stopped" | "no-target" | Error> {
    const outcome = stopDaemon(deps).catch((e: Error) => e);
    await vi.runAllTimersAsync();
    return outcome;
  }

  async function expectRefused(deps: LifecycleDeps, reason: RegExp): Promise<void> {
    const outcome = await stop(deps);
    expect(outcome).toBeInstanceOf(Error);
    const message = (outcome as Error).message;
    expect(message).toMatch(/^Daemon state is missing — cannot stop safely\. Checked .*; listener (unavailable|responding)\./);
    expect(message).toMatch(reason);
    expect(message).toMatch(/no signal sent\.$/);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(fs.existsSync(lockFile())).toBe(true);
  }

  function fresh(): void { fs.rmSync(lockFile(), { force: true }); }

  it("stops the wedged child the reservation names: one SIGTERM to the child, never the launcher, and archives the reservation", async () => {
    const deps = reservedDeps();
    const raw = validLock();
    expect(await stop(deps)).toBe("stopped");
    expect(deps.kill).toHaveBeenCalledTimes(1);
    expect(deps.kill).toHaveBeenCalledWith(CHILD, "SIGTERM");
    expect(fs.existsSync(lockFile())).toBe(false);
    const archived = fs.readdirSync(home).filter((name) => name.startsWith("daemon-start.lock.stopped-"));
    expect(archived).toHaveLength(1);
    // The archive is the reservation stop read, with the mark it set before the signal,
    // and the release names that same text.
    const archivedText = fs.readFileSync(path.join(home, archived[0]!), "utf8");
    expect(archivedText.startsWith(raw)).toBe(true);
    expect(JSON.parse(archivedText.slice(raw.length))).toMatchObject({ retainedBy: "stop", reason: "stopping" });
    expect(deps.releaseStartReservation).toHaveBeenCalledWith(lockFile(), archivedText);
  });

  it("stops the child when the listener answers with the child's own PID", async () => {
    const deps = reservedDeps({ probe: async () => ({ ok: true, json: async () => ({ pid: CHILD }) }) });
    expect(await stop(deps)).toBe("stopped");
    expect(deps.kill).toHaveBeenCalledWith(CHILD, "SIGTERM");
  });

  it("refuses when the listener names another PID or no PID", async () => {
    await expectRefused(reservedDeps({ probe: async () => ({ ok: true, json: async () => ({ pid: 999 }) }) }), /names PID 999/);
    fresh();
    await expectRefused(reservedDeps({ probe: async () => ({ ok: true, json: async () => ({}) }) }), /names no PID/);
  });

  it("a body that never finishes is bounded like a listener that never answers (the wedge), not an endless wait", async () => {
    const deps = reservedDeps({ probe: async () => ({ ok: true, json: () => new Promise(() => {}) }) });
    expect(await stop(deps)).toBe("stopped");
    expect(deps.kill).toHaveBeenCalledWith(CHILD, "SIGTERM");
  });

  it("refuses when the listener stops answering in time only on the first check and then refuses", async () => {
    let calls = 0;
    const deps = reservedDeps({ probe: () => (++calls === 1 ? neverFetch() : Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))) });
    await expectRefused(deps, /now refuses/);
  });

  it("refuses while the launcher is alive or its liveness is unknown", async () => {
    await expectRefused(reservedDeps({ alive: [LAUNCHER, CHILD] }), /launcher PID 4242 is alive/);
    fresh();
    await expectRefused(reservedDeps({ liveness: { [LAUNCHER]: "unknown" } }), /launcher PID 4242 is of unknown liveness/);
  });

  it("refuses a reservation from another boot, and one that records no boot ID", async () => {
    await expectRefused(reservedDeps({ bootId: "boot-B" }), /boot ID/);
    fresh();
    await expectRefused(reservedDeps({ lock: header({}) + childRecord() }), /boot ID/);
  });

  it("refuses a reused PID: the process now at the child's PID has another start token", async () => {
    await expectRefused(reservedDeps({ token: "linux:999" }), /PID 5151 is now another process than the reserved child/);
    fresh();
    await expectRefused(reservedDeps({ token: null }), /start identity is unavailable/);
  });

  it("refuses a child record with no identity (an older CLI's reservation)", async () => {
    await expectRefused(reservedDeps({ lock: header() + JSON.stringify({ childPid: CHILD }) + "\n" }), /records no child identity/);
  });

  it("refuses when the checked endpoint is not the one the child was launched on", async () => {
    process.env["OPENRIG_URL"] = "http://127.0.0.1:7999";
    await expectRefused(reservedDeps(), /launched to listen at http:\/\/127\.0\.0\.1:7433, not at the checked http:\/\/127\.0\.0\.1:7999\/healthz/);
  });

  it("refuses when the child is gone or its liveness is unknown", async () => {
    await expectRefused(reservedDeps({ alive: [] }), /child PID 5151 is absent/);
    fresh();
    await expectRefused(reservedDeps({ liveness: { [CHILD]: "unknown" } }), /child PID 5151 is of unknown liveness/);
  });

  it("refuses a reservation that is not a launcher record followed by one child record", async () => {
    await expectRefused(reservedDeps({ lock: header() }), /not a launcher record followed by one child record/);
    fresh();
    await expectRefused(reservedDeps({ lock: validLock() + childRecord({ childPid: 6161 }) }), /not a launcher record/);
    fresh();
    await expectRefused(reservedDeps({ lock: header() + childRecord({ host: "bad host/x" }) }), /not a launcher record/);
  });

  it("a child record with a port out of range carries no endpoint, and is refused as an older CLI's", async () => {
    await expectRefused(reservedDeps({ lock: header() + childRecord({ port: 70000 }) }), /records no child identity/);
  });

  it("refuses when an unreadable daemon.json is present", async () => {
    await expectRefused(reservedDeps({ unreadableState: true }), /daemon\.json is present but unreadable/);
  });

  it("re-reads the child's liveness and start token right before the signal: a change during the listener check refuses", async () => {
    let token = "linux:777";
    // Only the check's own listener read carries a signal; the stop's earlier listener probe does not.
    const changed = reservedDeps({ probe: (init) => { if (init?.signal) token = "linux:888"; return neverFetch(); } });
    changed.processStartToken = vi.fn((pid: number) => (pid === CHILD ? token : undefined));
    await expectRefused(changed, /PID 5151 is now another process than the reserved child \(start linux:888, reserved linux:777\) after the listener check/);
    fresh();
    let exited = false;
    const gone = reservedDeps({ probe: (init) => { if (init?.signal) exited = true; return neverFetch(); } });
    gone.processLiveness = vi.fn((pid: number) => (pid === CHILD && !exited ? "alive" : "dead"));
    await expectRefused(gone, /child PID 5151 is absent after the listener check/);
  });

  it("an unknown pid namespace is no evidence of the host's: a record without one, or an unreadable own one, refuses", async () => {
    const { pidNamespace: _omitted, ...withoutNamespace } = JSON.parse(childRecord()) as Record<string, unknown>;
    await expectRefused(reservedDeps({ lock: header() + JSON.stringify(withoutNamespace) + "\n" }), /records no pid namespace for its child/);
    fresh();
    await expectRefused(reservedDeps({ pidNamespace: null }), /this shell's pid namespace is unknown/);
  });

  it("aborts its own listener request and body at the check's deadline, and still reads the timeout as the wedge", async () => {
    let seen: AbortSignal | undefined;
    let abortedBeforeSignal: boolean | undefined;
    const deps = reservedDeps({
      probe: async (init) => {
        seen = init?.signal;
        // Headers arrive, then the body stays open until something aborts it.
        return { ok: true, json: () => new Promise((_, reject) => seen?.addEventListener("abort", () => reject(seen?.reason))) };
      },
    });
    const kill = deps.kill as ReturnType<typeof vi.fn>;
    const realKill = kill.getMockImplementation()!;
    kill.mockImplementation((pid: number, signal: string) => { abortedBeforeSignal = seen?.aborted; return realKill(pid, signal); });
    expect(await stop(deps)).toBe("stopped");
    expect(seen).toBeDefined();
    expect(seen!.aborted).toBe(true);
    expect(abortedBeforeSignal).toBe(true);
    expect(deps.kill).toHaveBeenCalledWith(CHILD, "SIGTERM");
  });

  it("with realDeps' fetch and a local server that sends headers and holds the body open, the check's request is aborted and its socket closed by the 250 ms deadline", async () => {
    vi.useRealTimers();
    let arrived: number | undefined;
    let closed: number | undefined;
    let seen: AbortSignal | undefined;
    let socketClosed!: () => void;
    const closedOnce = new Promise<void>((resolve) => { socketClosed = resolve; });
    const server = createHttpServer((req, res) => {
      arrived = Date.now();
      req.socket.on("close", () => { closed = Date.now(); socketClosed(); });
      // Headers go out; the body never ends.
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"pid":');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    process.env["OPENRIG_URL"] = `http://127.0.0.1:${port}`;
    try {
      // Only the check's own listener read carries a signal: that one goes over the real fetch to the server.
      const deps = reservedDeps({
        lock: header() + childRecord({ port }),
        probe: (init) => {
          if (!init?.signal) return neverFetch();
          seen = init.signal;
          return realDeps().fetch(`http://127.0.0.1:${port}/healthz`, init);
        },
      });
      const kill = deps.kill as ReturnType<typeof vi.fn>;
      const realKill = kill.getMockImplementation()!;
      let abortedBeforeSignal: boolean | undefined;
      // The kill stays mocked: no real process gets a signal. It only records whether the request was already aborted.
      kill.mockImplementation((pid: number, signal: string) => { abortedBeforeSignal = seen?.aborted; return realKill(pid, signal); });
      const outcome = await stopDaemon(deps).catch((e: Error) => e);
      await Promise.race([closedOnce, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      expect(outcome).toBe("stopped");
      expect(arrived).toBeDefined();
      expect(closed).toBeDefined();
      // The deadline is 250 ms; the margin covers the event loop of a loaded test host.
      expect(closed! - arrived!).toBeLessThan(250 + 500);
      expect(abortedBeforeSignal).toBe(true);
      expect(deps.kill).toHaveBeenCalledWith(CHILD, "SIGTERM");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses from another pid namespace than the reservation's", async () => {
    await expectRefused(reservedDeps({ pidNamespace: "pid:[4026532999]" }), /another pid namespace/);
    fresh();
    await expectRefused(reservedDeps({ lock: header() + childRecord({ pidNamespace: "pid:[4026532111]" }) }), /another pid namespace/);
  });

  it("a child that survives SIGTERM: one signal, and the reservation is retained", async () => {
    const deps = reservedDeps({ exits: false });
    const outcome = await stop(deps) as Error;
    expect(outcome.message).toMatch(/did not exit after SIGTERM.*start-reservation child PID 5151 present.*start reservation retained/);
    expect(deps.kill).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(lockFile())).toBe(true);
  });

  it("a child that exits without a matching clean receipt: drain unverified, reservation retained", async () => {
    expect((await stop(reservedDeps({ receipt: null })) as Error).message)
      .toMatch(/drain completion unverified \(no matching shutdown receipt\); start reservation retained/);
    expect(fs.existsSync(lockFile())).toBe(true);
    fresh();
    expect((await stop(reservedDeps({ receipt: () => cleanReceipt(999) })) as Error).message).toMatch(/drain completion unverified/);
    fresh();
    // The child's own clean receipt, but from a shutdown that began before this stop's signal.
    const stale = (pid: number) => JSON.stringify({ ...JSON.parse(cleanReceipt(pid)), startedAt: new Date(Date.now() - 60_000).toISOString() });
    expect((await stop(reservedDeps({ receipt: stale })) as Error).message).toMatch(/drain completion unverified/);
    fresh();
    const timedOut = (pid: number) => JSON.stringify({ ...JSON.parse(cleanReceipt(pid)), outcome: "timed-out", phase: "drain" });
    expect((await stop(reservedDeps({ receipt: timedOut })) as Error).message).toMatch(/incomplete shutdown: timed-out/);
    expect(fs.existsSync(lockFile())).toBe(true);
  });

  it("a reservation stop retained after a shutdown it couldn't verify keeps a later start refused, though both PIDs are gone", async () => {
    // The start's same-boot check, as realDeps passes it: this boot, this shell's namespace, both PIDs dead.
    const nextStart = () => acquireDaemonStartLock(home, { bootId: "boot-A", bootedAtMs: Date.parse(STARTED_AT) - 60_000, processLiveness: () => "dead", pidNamespace: "host" });
    const timedOut = (pid: number) => JSON.stringify({ ...JSON.parse(cleanReceipt(pid)), outcome: "timed-out", phase: "drain" });
    for (const [receipt, reason] of [[timedOut, "incomplete-shutdown"], [null, "no-receipt"]] as const) {
      const deps = reservedDeps({ receipt });
      const raw = validLock();
      const outcome = (await stop(deps)) as Error;
      expect(outcome).toBeInstanceOf(Error);
      expect(outcome.message).toMatch(/start reservation retained/);
      const kept = fs.readFileSync(lockFile(), "utf8");
      expect(kept.startsWith(raw)).toBe(true);
      expect(kept.slice(raw.length).trim().split("\n").map((line) => JSON.parse(line).reason)).toEqual(["stopping", reason]);
      expect(() => nextStart()).toThrow(/already reserved/);
      expect(fs.readdirSync(home).filter((name) => name.startsWith("daemon-start.lock."))).toEqual([]);
      fresh();
    }
  });

  it("a start that runs while stop verifies the shutdown refuses, though both PIDs are already gone", async () => {
    const deps = reservedDeps({ receipt: null });
    const kill = deps.kill;
    let during: unknown;
    deps.kill = vi.fn((pid: number, signal: string) => {
      const sent = kill(pid, signal);
      // The child is gone and the launcher is dead; stop hasn't verified anything yet.
      try { acquireDaemonStartLock(home, { bootId: "boot-A", bootedAtMs: Date.parse(STARTED_AT) - 60_000, processLiveness: () => "dead", pidNamespace: "host" }); } catch (error) { during = error; }
      return sent;
    });
    expect((await stop(deps)) as Error).toBeInstanceOf(Error);
    expect((during as Error).message).toMatch(/already reserved/);
    expect(fs.existsSync(lockFile())).toBe(true);
  });

  describe("the stopping mark that couldn't be written", () => {
    const startNow = () => acquireDaemonStartLock(home, { bootId: "boot-A", bootedAtMs: Date.parse(STARTED_AT) - 60_000, processLiveness: () => "dead", pidNamespace: "host" });
    const warned = () => vi.mocked(console.warn).mock.calls.map((call) => String(call[0]));

    it("an ordinary write failure doesn't refuse: the stop goes on, says why, and no start archives it while it verifies", async () => {
      const deps = reservedDeps();
      const write = fs.writeSync;
      const failing = vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
        if (typeof data === "string" && data.includes('"retainedBy"')) throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
        return (write as (...args: unknown[]) => number)(fd, data, ...rest);
      }) as typeof fs.writeSync);
      // The child is gone and the launcher is dead, and no mark is there: a start tried at the signal and while stop
      // checks the listener, before it has verified anything.
      const during: unknown[] = [];
      const tryStart = () => { try { startNow().release(); during.push("started"); } catch (error) { during.push(error); } };
      const kill = deps.kill, fetch = deps.fetch;
      let signalled = false;
      deps.kill = vi.fn((pid: number, signal: string) => { const sent = kill(pid, signal); signalled = true; tryStart(); return sent; });
      deps.fetch = vi.fn(async (...args: Parameters<LifecycleDeps["fetch"]>) => {
        if (signalled) tryStart();
        return fetch(...args);
      }) as LifecycleDeps["fetch"];
      try {
        expect(await stop(deps)).toBe("stopped");
      } finally {
        failing.mockRestore();
      }
      expect(deps.kill).toHaveBeenCalledTimes(1);
      expect(deps.kill).toHaveBeenCalledWith(CHILD, "SIGTERM");
      expect(during.length).toBeGreaterThanOrEqual(2);
      for (const outcome of during) expect((outcome as Error).message).toMatch(/already reserved/);
      expect(warned()).toContainEqual(expect.stringMatching(/the "stopping" mark was not written: the write failed \(EIO\); stop checked the child again and goes on/));
      expect(fs.existsSync(lockFile())).toBe(false);
      expect(fs.readdirSync(home).filter((name) => name.includes(".claim-"))).toEqual([]);
    });

    it("a reservation that really changed before the mark still refuses, and says how; no signal", async () => {
      const deps = reservedDeps();
      const retain = deps.retainStartReservation!;
      deps.retainStartReservation = vi.fn((file: string, raw: string, reason: string) => {
        // The path now names another child.
        fs.writeFileSync(`${file}.next`, header() + childRecord({ childPid: CHILD + 1 }));
        fs.renameSync(`${file}.next`, file);
        return retain(file, raw, reason);
      });
      await expectRefused(deps, /the reservation changed while stop was checking it: its content changed; no signal sent\.$/);
      expect(fs.readFileSync(lockFile(), "utf8")).toBe(header() + childRecord({ childPid: CHILD + 1 }));
      expect(fs.readdirSync(home).filter((name) => name.includes(".claim-"))).toEqual([]);
    });

    it("a claim left by an interrupted operation doesn't refuse the stop for good: it goes on and names the claim", async () => {
      const deps = reservedDeps();
      const claim = `${lockFile()}.claim-${fs.statSync(lockFile()).ino}`;
      fs.linkSync(lockFile(), claim);
      expect(await stop(deps)).toBe("stopped");
      expect(deps.kill).toHaveBeenCalledTimes(1);
      expect(deps.kill).toHaveBeenCalledWith(CHILD, "SIGTERM");
      expect(warned()).toContainEqual(expect.stringContaining(`the "stopping" mark was not written: the claim file ${claim} is present`));
      // The claim isn't this stop's to remove: it stays, so the reservation does too, and stop says it wasn't released.
      expect(fs.existsSync(claim)).toBe(true);
      expect(warned()).toContainEqual(expect.stringMatching(/was not released/));
    });

    it("a claim that can't be taken (a link error other than EEXIST) is an I/O failure: the stop goes on and says what failed", async () => {
      const deps = reservedDeps();
      const link = fs.linkSync;
      const failing = vi.spyOn(fs, "linkSync").mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
        if (String(to).includes(".claim-")) throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
        return link(from, to);
      }) as typeof fs.linkSync);
      try {
        expect(await stop(deps)).toBe("stopped");
      } finally {
        failing.mockRestore();
      }
      expect(deps.kill).toHaveBeenCalledTimes(1);
      expect(deps.kill).toHaveBeenCalledWith(CHILD, "SIGTERM");
      expect(warned()).toContainEqual(expect.stringMatching(/the "stopping" mark was not written: the claim on it couldn't be taken \(EPERM\); stop checked the child again and goes on/));
    });

    it("a claim held by a removal in progress, which only follows a dead child, refuses on the second look: no signal", async () => {
      const liveness: Record<number, "alive" | "dead" | "unknown"> = {};
      const deps = reservedDeps({ liveness });
      fs.linkSync(lockFile(), `${lockFile()}.claim-${fs.statSync(lockFile()).ino}`);
      const retain = deps.retainStartReservation!;
      deps.retainStartReservation = vi.fn((file: string, raw: string, reason: string) => {
        const mark = retain(file, raw, reason);
        liveness[CHILD] = "dead"; // the remover saw the child gone
        return mark;
      });
      await expectRefused(deps, /child PID \d+ is absent after the stopping mark; no signal sent\.$/);
    });
  });

  it("a later stop still reads a reservation an earlier stop retained, and releases it after a clean shutdown", async () => {
    fs.writeFileSync(lockFile(), validLock() + JSON.stringify({ retainedBy: "stop", reason: "no-receipt", at: NOW.toISOString() }) + "\n");
    const deps = reservedDeps({ lock: null });
    expect(await stop(deps)).toBe("stopped");
    expect(deps.kill).toHaveBeenCalledWith(CHILD, "SIGTERM");
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it("stopped, but a reservation that changed before its release is left in place", async () => {
    const deps = reservedDeps();
    deps.releaseStartReservation = vi.fn((file: string, raw: string) => {
      fs.appendFileSync(file, "\n"); // rewritten by someone else since stop read it
      return archiveSpentReservation(file, raw);
    });
    expect(await stop(deps)).toBe("stopped");
    expect(fs.existsSync(lockFile())).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/was not released/));
  });

  it("a refused listener with a reservation is still today's no-target, with nothing signalled", async () => {
    const deps = reservedDeps({ probe: () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })) });
    expect(await stop(deps)).toBe("no-target");
    expect(deps.kill).not.toHaveBeenCalled();
  });

  it("without a reservation the refusal is today's, word for word, and nothing is signalled", async () => {
    const deps = reservedDeps({ lock: null });
    const outcome = await stop(deps) as Error;
    expect(outcome.message).toMatch(/^Daemon state is missing — cannot stop safely\. Checked \S+; listener unavailable\.$/);
    expect(deps.kill).not.toHaveBeenCalled();
  });
});

// ===================================================================
// #3953 — stop with no daemon.json and no start reservation stop can act on (none, or an older CLI's whose launcher is
// gone): the daemon is identified as the daemon identifies a database's holder: its listener names its PID, and that
// PID writes this home's daemon.log on stdout and stderr. Every pid is fictional; kill is a vi.fn and liveness is
// simulated, so no real process is signalled.
// ===================================================================
describe("#3953 — stop: a live daemon whose record is missing", () => {
  const DAEMON = 6262;
  const LAUNCHER = 4242;
  const ENDPOINT = "http://127.0.0.1:7433";
  const receiptPath = path.join(path.dirname(STATE_FILE), "daemon-shutdown.json");
  let home: string;
  let savedUrl: string | undefined;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stop-unrecorded-"));
    savedUrl = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = ENDPOINT;
    vi.useFakeTimers({ now: new Date("2026-11-25T21:00:00.000Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
    if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
    else delete process.env["OPENRIG_URL"];
  });

  const lockFile = () => path.join(home, "daemon-start.lock");
  /** An older CLI's reservation: a launcher record, then a child record with no identity. */
  const olderLock = () => JSON.stringify({ launcherPid: LAUNCHER, startedAt: "2026-11-20T10:37:00.000Z" }) + "\n" + JSON.stringify({ childPid: DAEMON }) + "\n";

  function unrecordedDeps(opts: {
    /** The listener's body before the signal (default: this daemon's PID); after the signal it refuses. */
    answers?: unknown;
    /** The listener before the signal: answers (default), refuses, or never answers. */
    listener?: "answers" | "refused" | "hangs";
    /** Whether the answering PID writes this home's log; null = this CLI has no such probe. */
    writes?: boolean | { failure: string } | null;
    lock?: string;
    alive?: number[];
    exits?: boolean;
    receipt?: boolean;
    unreadableState?: boolean;
  } = {}): LifecycleDeps {
    if (opts.lock) fs.writeFileSync(lockFile(), opts.lock);
    const alive = new Set(opts.alive ?? [DAEMON]);
    let signalled = false;
    let receipt: string | null = null;
    const underHome = (p: string) => p.startsWith(home + path.sep) && fs.existsSync(p);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    return mockDeps({
      homeDir: home,
      exists: vi.fn((p: string) => (opts.unreadableState && p === STATE_FILE) || underHome(p)),
      readFile: vi.fn((p: string) => {
        if (p === receiptPath) return receipt;
        if (opts.unreadableState && p === STATE_FILE) return "{not json";
        return underHome(p) ? fs.readFileSync(p, "utf8") : null;
      }),
      isProcessAlive: vi.fn((pid: number) => alive.has(pid)),
      processLiveness: vi.fn((pid: number) => (alive.has(pid) ? "alive" : "dead")),
      ...(opts.writes === null ? {} : {
        writesOutputTo: vi.fn((pid: number, file: string) => typeof opts.writes === "object" ? opts.writes
          : pid === DAEMON && file === LOG_FILE && (opts.writes ?? true)),
      }),
      kill: vi.fn((pid: number) => {
        signalled = true;
        if (opts.exits !== false) { alive.delete(pid); if (opts.receipt !== false) receipt = cleanReceipt(pid); }
        return true;
      }),
      fetch: vi.fn(async () => {
        if (signalled || opts.listener === "refused") throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        if (opts.listener === "hangs") return neverFetch();
        return { ok: true, json: async () => (opts.answers === undefined ? { pid: DAEMON } : opts.answers) };
      }),
    });
  }

  async function stop(deps: LifecycleDeps): Promise<"stopped" | "no-target" | Error> {
    const outcome = stopDaemon(deps).catch((e: Error) => e);
    await vi.runAllTimersAsync();
    return outcome;
  }

  async function expectRefused(deps: LifecycleDeps, reason: RegExp): Promise<string> {
    const outcome = await stop(deps);
    expect(outcome).toBeInstanceOf(Error);
    const message = (outcome as Error).message;
    expect(message).toMatch(/^Daemon state is missing — cannot stop safely\. Checked \S+; listener (unavailable|responding)\./);
    expect(message).toMatch(reason);
    expect(deps.kill).not.toHaveBeenCalled();
    return message;
  }

  it("stops the live daemon its listener and this home's log both name: one SIGTERM, a clean receipt, and a note saying how it was identified", async () => {
    const deps = unrecordedDeps();
    expect(await stop(deps)).toBe("stopped");
    expect(deps.kill).toHaveBeenCalledTimes(1);
    expect(deps.kill).toHaveBeenCalledWith(DAEMON, "SIGTERM");
    expect(deps.writesOutputTo).toHaveBeenCalledWith(DAEMON, LOG_FILE);
    expect(console.warn).toHaveBeenCalledWith(`daemon.json was missing, so this stop identified the daemon: PID ${DAEMON} answered ${ENDPOINT}/healthz with its PID and writes ${LOG_FILE}. It stopped cleanly; 'rig daemon start' records a new daemon.json.`);
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  it("checks the identified PID again just before the signal, and sends none when it no longer writes this home's log", async () => {
    const deps = unrecordedDeps();
    // Identified a moment ago; by the signal, that PID belongs to a process that writes elsewhere.
    vi.mocked(deps.writesOutputTo!).mockReturnValueOnce(true).mockReturnValueOnce(false);
    const outcome = await stop(deps);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toBe(`Cannot stop safely: PID ${DAEMON} no longer shows as writing ${LOG_FILE}; no signal sent, no daemon.json was recorded.`);
    expect(deps.writesOutputTo).toHaveBeenCalledTimes(2);
    expect(deps.kill).not.toHaveBeenCalled();
  });

  it("a listener that sends its headers and stalls before the body isn't identified: the read is bounded, aborted, and nothing is signalled", async () => {
    const deps = unrecordedDeps();
    const signals: AbortSignal[] = [];
    vi.mocked(deps.fetch).mockImplementation(async (_url: string, init?: { signal?: AbortSignal }) => {
      if (init?.signal) signals.push(init.signal);
      return { ok: true, json: () => new Promise<unknown>(() => {}) };
    });
    const outcome = await stop(deps);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/Not identified as this home's daemon: the listener at \S+ gave no readable answer \(healthz probe timed out for \S+\); no signal sent\.$/);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(deps.kill).not.toHaveBeenCalled();
  });

  it("a check just before the signal that can't read stops the daemon as identified, and the report says the check couldn't read", async () => {
    const deps = unrecordedDeps();
    vi.mocked(deps.writesOutputTo!).mockReturnValueOnce(true).mockReturnValueOnce({ failure: "lsof timed out" });
    expect(await stop(deps)).toBe("stopped");
    expect(deps.kill).toHaveBeenCalledTimes(1);
    expect(deps.kill).toHaveBeenCalledWith(DAEMON, "SIGTERM");
    expect(console.warn).toHaveBeenCalledWith(`daemon.json was missing, so this stop identified the daemon: PID ${DAEMON} answered ${ENDPOINT}/healthz with its PID and writes ${LOG_FILE}; whether it still writes ${LOG_FILE} couldn't be read again just before the signal (lsof timed out), so it was signalled as identified. It stopped cleanly; 'rig daemon start' records a new daemon.json.`);
  });

  it("a daemon that exits on its own before the signal isn't signalled, and its stop is judged as one that already exited", async () => {
    const deps = unrecordedDeps();
    vi.mocked(deps.writesOutputTo!).mockReturnValueOnce(true).mockImplementationOnce(() => {
      // It exits cleanly between identification and the check: no process, a clean receipt, a refusing listener.
      vi.mocked(deps.isProcessAlive).mockReturnValue(false);
      vi.mocked(deps.readFile).mockImplementation((p: string) => (p === receiptPath ? cleanReceipt(DAEMON) : null));
      vi.mocked(deps.fetch!).mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
      return false;
    });
    expect(await stop(deps)).toBe("stopped");
    expect(deps.writesOutputTo).toHaveBeenCalledTimes(2);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(`daemon.json was missing, so this stop identified the daemon: PID ${DAEMON} answered ${ENDPOINT}/healthz with its PID and writes ${LOG_FILE}. It stopped cleanly; 'rig daemon start' records a new daemon.json.`);
  });

  it("never chooses a process that only owns the port: a listener whose PID doesn't write this home's log is refused", async () => {
    const message = await expectRefused(unrecordedDeps({ answers: { pid: 999 } }),
      /Not identified as this home's daemon: the listener at \S+ is PID 999, which doesn't write \S+daemon\.log, so it isn't shown to be this home's daemon; no signal sent\.$/);
    expect(message).not.toMatch(/stopped/);
    await expectRefused(unrecordedDeps({ writes: false }), /is PID 6262, which doesn't write/);
  });

  it("a listener that names no PID, or a process whose files can't be read, refuses and says why", async () => {
    await expectRefused(unrecordedDeps({ answers: {} }), /the listener at \S+ names no PID; no signal sent\.$/);
    await expectRefused(unrecordedDeps({ writes: { failure: "lsof isn't installed" } }), /whether PID 6262 writes \S+ couldn't be read \(lsof isn't installed\)/);
    await expectRefused(unrecordedDeps({ writes: null }), /this CLI can't read which file a process writes/);
  });

  it("an older CLI's reservation whose launcher is gone doesn't block the identification; one whose launcher is alive (a start in progress) does", async () => {
    const stale = unrecordedDeps({ lock: olderLock() });
    expect(await stop(stale)).toBe("stopped");
    expect(stale.kill).toHaveBeenCalledWith(DAEMON, "SIGTERM");
    // Both PIDs it names are gone now: the next start archives it, as it archives any abandoned reservation.
    expect(fs.existsSync(lockFile())).toBe(true);
    fs.rmSync(lockFile());
    const starting = await expectRefused(unrecordedDeps({ lock: olderLock(), alive: [DAEMON, LAUNCHER] }),
      /records no child identity .*; launcher PID 4242 is alive, so a start may be in progress; no signal sent\./);
    expect(starting).not.toMatch(/Not identified/);
  });

  it("a reservation stop can't act on for any other reason is never bypassed", async () => {
    const lock = JSON.stringify({ launcherPid: LAUNCHER, startedAt: "2026-11-20T10:37:00.000Z", bootId: "boot-A" }) + "\n"
      + JSON.stringify({ childPid: DAEMON, startToken: "lstart:x", pidNamespace: "host", host: "127.0.0.1", port: 7433 }) + "\n";
    const message = await expectRefused(unrecordedDeps({ lock }), /boot ID/);
    expect(message).not.toMatch(/Not identified/);
  });

  it("an unreadable daemon.json is never bypassed", async () => {
    const deps = unrecordedDeps({ unreadableState: true });
    const message = await expectRefused(deps, /listener responding\.$/);
    expect(deps.writesOutputTo).not.toHaveBeenCalled();
    expect(message).not.toMatch(/Not identified/);
  });

  it("a listener that doesn't answer in time (a wedge) isn't identified; no listener is still no-target", async () => {
    const wedged = unrecordedDeps({ listener: "hangs" });
    await expectRefused(wedged, /listener unavailable\.$/);
    expect(wedged.writesOutputTo).not.toHaveBeenCalled();
    const none = unrecordedDeps({ listener: "refused" });
    expect(await stop(none)).toBe("no-target");
    expect(none.kill).not.toHaveBeenCalled();
    expect(none.writesOutputTo).not.toHaveBeenCalled();
  });

  it("an identified daemon that doesn't exit, or exits with no matching receipt, is reported without claiming a state file", async () => {
    const stuck = await stop(unrecordedDeps({ exits: false })) as Error;
    expect(stuck.message).toMatch(/^Daemon did not exit after SIGTERM within \d+ms; targeted \S+; checked \S+; PID 6262 present; listener \w+; SIGTERM requested at \S+; no daemon\.json was recorded\.$/);
    const silent = await stop(unrecordedDeps({ receipt: false })) as Error;
    expect(silent.message).toMatch(/drain completion unverified \(no matching shutdown receipt\); no daemon\.json was recorded\./);
  });
});

describe.skipIf(process.platform === "win32")("#3953 — realDeps reads a process's stdout and stderr with lsof", () => {
  it("names the file a process writes on stdout and stderr, and no other", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "writes-output-"));
    const log = path.join(dir, "daemon.log");
    const other = path.join(dir, "other.log");
    fs.writeFileSync(other, "");
    const fd = fs.openSync(log, "a");
    const { spawn } = await import("node:child_process");
    const child = spawn("sleep", ["30"], { stdio: ["ignore", fd, fd] });
    fs.closeSync(fd);
    try {
      const probe = realDeps().writesOutputTo!;
      const first = probe(child.pid!, log);
      if (typeof first === "object" && first.failure === "lsof isn't installed") return; // nothing to read with here
      expect(first).toBe(true);
      expect(probe(child.pid!, other)).toBe(false);
      expect(probe(process.pid, log)).toBe(false);
    } finally {
      child.kill("SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The whole stop, with real processes, HTTP and signals: a stand-in for a daemon (not OpenRig) that writes this test
  // home's daemon.log, answers /healthz with its PID on its own port, and on SIGTERM closes its listener and connections,
  // drains briefly and writes a clean shutdown receipt, as the daemon does.
  const STAND_IN = `const http=require("node:http"),fs=require("node:fs"),path=require("node:path");const dir=process.argv[1],instant=process.argv[2]==="instant";
const server=http.createServer((q,r)=>{r.setHeader("content-type","application/json");r.end(JSON.stringify({status:"ok",pid:process.pid}))});
server.listen(0,"127.0.0.1",()=>console.log("listening "+server.address().port));
process.on("SIGTERM",()=>{const t=new Date().toISOString();const done=()=>{fs.writeFileSync(path.join(dir,"daemon-shutdown.json"),JSON.stringify({schema:"openrig.daemon-shutdown/v1",pid:process.pid,startedAt:t,completedAt:new Date().toISOString(),outcome:"clean",phase:"complete",failures:[]}));process.exit(0)};
if(instant)return done();server.close();server.closeAllConnections();setTimeout(done,200)});`;

  /** `instant`: exits the moment it's signalled, closing nothing first (the case that left a pooled socket to reset). */
  async function standIn(output: string, exit: "drain" | "instant" = "drain"): Promise<{ child: import("node:child_process").ChildProcess; port: number }> {
    const fd = fs.openSync(output, "a");
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["-e", STAND_IN, path.dirname(STATE_FILE), exit], { stdio: ["ignore", fd, fd] });
    fs.closeSync(fd);
    for (let i = 0; i < 100; i++) {
      const port = /listening (\d+)/.exec(fs.readFileSync(output, "utf8"))?.[1];
      if (port) return { child, port: Number(port) };
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    child.kill("SIGKILL");
    throw new Error("the stand-in never listened");
  }

  async function waitForChildExit(child: import("node:child_process").ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }

  it("stops a live process with no daemon.json once its listener and this home's daemon.log both name it, and leaves one that writes elsewhere running", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    const receipt = path.join(path.dirname(STATE_FILE), "daemon-shutdown.json");
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "other-home-"));
    expect(fs.existsSync(STATE_FILE)).toBe(false);
    const ours = await standIn(LOG_FILE);
    const theirs = await standIn(path.join(elsewhere, "daemon.log"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Another home's process on the checked port: refused, nothing signalled.
      process.env["OPENRIG_URL"] = `http://127.0.0.1:${theirs.port}`;
      await expect(stopDaemon(realDeps())).rejects.toThrow(new RegExp(`is PID ${theirs.child.pid}, which doesn't write .*daemon\\.log, so it isn't shown to be this home's daemon; no signal sent\\.$`));
      expect(theirs.child.exitCode).toBeNull();
      expect(theirs.child.signalCode).toBeNull();

      // This home's: stopped the normal way.
      process.env["OPENRIG_URL"] = `http://127.0.0.1:${ours.port}`;
      expect(await stopDaemon(realDeps())).toBe("stopped");
      // stopDaemon sees the PID gone as soon as the kernel does; Node records exitCode only when it reaps the child
      // on a later event-loop turn, which a loaded machine can delay.
      await waitForChildExit(ours.child);
      expect(ours.child.exitCode ?? ours.child.signalCode).not.toBeNull();
      expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^daemon\\.json was missing, so this stop identified the daemon: PID ${ours.child.pid} answered`)));
    } finally {
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
      else delete process.env["OPENRIG_URL"];
      ours.child.kill("SIGKILL");
      theirs.child.kill("SIGKILL");
      fs.rmSync(LOG_FILE, { force: true });
      fs.rmSync(receipt, { force: true });
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  }, 30_000);

  // #3957: a stop's probes must not reuse a pooled connection the daemon has since closed: reused, it resets, and a stop
  // that worked read "listener unavailable … unverified". Each probe asks for a connection of its own.
  it("sends every health probe on a connection of its own", async () => {
    const { createServer } = await import("node:http");
    const seen: Array<string | undefined> = [];
    let connections = 0;
    const server = createServer((req, res) => { seen.push(req.headers.connection); res.end(JSON.stringify({ pid: 1 })); });
    server.on("connection", () => { connections++; });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`;
      const probe = realDeps().fetch;
      for (let i = 0; i < 3; i++) expect(await (await probe(url)).json?.()).toEqual({ pid: 1 });
      expect(seen).toEqual(["close", "close", "close"]);
      expect(connections).toBe(3);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("a daemon that exits the moment it's signalled, closing nothing first, still reads as stopped", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    const receipt = path.join(path.dirname(STATE_FILE), "daemon-shutdown.json");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (let round = 0; round < 3; round++) {
        fs.rmSync(LOG_FILE, { force: true });
        fs.rmSync(receipt, { force: true });
        const ours = await standIn(LOG_FILE, "instant");
        try {
          process.env["OPENRIG_URL"] = `http://127.0.0.1:${ours.port}`;
          expect(await stopDaemon(realDeps())).toBe("stopped");
        } finally {
          ours.child.kill("SIGKILL");
        }
      }
    } finally {
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
      else delete process.env["OPENRIG_URL"];
      fs.rmSync(LOG_FILE, { force: true });
      fs.rmSync(receipt, { force: true });
    }
  }, 60_000);
});

describe("#3315 — archiveSpentReservation", () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "spent-reservation-")); });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it.each(["same inode", "other file", "symlink"])("resumes a partial stop archive only for the same inode: %s", (kind) => {
    const file = path.join(home, "daemon-start.lock");
    const raw = "a\nb\n";
    fs.writeFileSync(file, raw);
    const archive = `${file}.stopped-${fs.statSync(file).ino}`;
    if (kind === "same inode") fs.linkSync(file, archive);
    else if (kind === "symlink") fs.symlinkSync(file, archive);
    else fs.writeFileSync(archive, "other");
    expect(archiveSpentReservation(file, raw)).toBe(kind === "same inode" ? archive : undefined);
    expect(fs.existsSync(file)).toBe(kind !== "same inode");
    expect(fs.readFileSync(archive, "utf8")).toBe(kind === "other file" ? "other" : raw);
  });

  it("archives the reservation under its inode only while it holds exactly the expected bytes, and only once", () => {
    const file = path.join(home, "daemon-start.lock");
    fs.writeFileSync(file, "a\nb\n");
    expect(archiveSpentReservation(file, "a\nb\nc\n")).toBeUndefined();
    expect(fs.existsSync(file)).toBe(true);
    const ino = fs.statSync(file).ino;
    // Another stop already took this inode's archive name: this one leaves the file alone.
    fs.writeFileSync(`${file}.stopped-${ino}`, "other");
    expect(archiveSpentReservation(file, "a\nb\n")).toBeUndefined();
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(`${file}.stopped-${ino}`);
    expect(archiveSpentReservation(file, "a\nb\n")).toBe(`${file}.stopped-${ino}`);
    expect(fs.existsSync(file)).toBe(false);
    expect(archiveSpentReservation(file, "a\nb\n")).toBeUndefined();
  });
});

describe("#3315 — realDeps fetch forwards the caller's abort signal", () => {
  it("aborting the signal cancels the underlying request", async () => {
    const seen: AbortSignal[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => new Promise((_, reject) => {
      const signal = (init as RequestInit).signal!;
      seen.push(signal);
      signal.addEventListener("abort", () => reject(signal.reason));
    }));
    try {
      const controller = new AbortController();
      const pending = realDeps().fetch("http://127.0.0.1:1/healthz", { signal: controller.signal });
      controller.abort(new Error("check deadline"));
      await expect(pending).rejects.toThrow("check deadline");
      expect(seen).toHaveLength(1);
      expect(seen[0]!.aborted).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

// #4181: the bearer checks a daemon started with, recorded from the environment its launcher gave it, and shown only
// for the daemon a record describes. The token values are disposable, distinct, and must appear in nothing written.
describe("#4181 — the bearer checks a start records and status shows", () => {
  const OPERATOR = `op-${Math.random().toString(36).slice(2)}-4181`;
  const TERMINAL = `term-${Math.random().toString(36).slice(2)}-4181`;
  const KEYS = ["OPENRIG_AUTH_BEARER_TOKEN", "OPENRIG_TERMINAL_BEARER_TOKEN", "OPENRIG_BIND_HOST", "OPENRIG_URL"] as const;
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    for (const key of KEYS) delete process.env[key];
  });
  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  async function startWith(env: Partial<Record<(typeof KEYS)[number], string>>, host?: string) {
    Object.assign(process.env, env);
    const recordChild = vi.fn();
    const deps = startableDeps({ acquireStartLock: () => ({ recordChild, release: vi.fn() }) });
    await startDaemon({ port: 7433, ...(host ? { host } : {}), db: "/tmp/test-4181.db" }, deps);
    const written = (deps.writeFile as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[1])).join("\n");
    const reserved = JSON.stringify(recordChild.mock.calls);
    for (const token of [OPERATOR, TERMINAL]) {
      expect(written, "a token reached daemon.json").not.toContain(token);
      expect(reserved, "a token reached the start reservation").not.toContain(token);
    }
    return { state: writtenState(deps), reservedChild: recordChild.mock.calls[0]![1] as Record<string, unknown> };
  }

  it.each([
    ["no token", {}, undefined, { operator: "absent", terminal: "absent" }],
    ["the operator token on the default bind", { OPENRIG_AUTH_BEARER_TOKEN: OPERATOR }, undefined, { operator: "configured", terminal: "absent" }],
    ["an empty operator token", { OPENRIG_AUTH_BEARER_TOKEN: "" }, undefined, { operator: "empty", terminal: "absent" }],
    ["both tokens", { OPENRIG_AUTH_BEARER_TOKEN: OPERATOR, OPENRIG_TERMINAL_BEARER_TOKEN: TERMINAL }, "127.0.0.1", { operator: "configured", terminal: "configured" }],
    ["the operator token on an explicit loopback bind", { OPENRIG_AUTH_BEARER_TOKEN: OPERATOR }, "127.0.0.1", { operator: "configured", terminal: "absent" }],
    ["the operator token on an explicit bind outside loopback and tailnet", { OPENRIG_AUTH_BEARER_TOKEN: OPERATOR }, "0.0.0.0", { operator: "configured", terminal: "operator" }],
    ["the operator token and an OPENRIG_BIND_HOST the child inherits", { OPENRIG_AUTH_BEARER_TOKEN: OPERATOR, OPENRIG_BIND_HOST: "0.0.0.0" }, undefined, { operator: "configured", terminal: "operator" }],
  ] as const)("with %s, records the checks in daemon.json and the reservation, and no token", async (_case, env, host, checks) => {
    const { state, reservedChild } = await startWith(env, host);
    expect(state.bearerChecks).toEqual(checks);
    expect(reservedChild.bearerChecks).toEqual(checks);
  });

  const running = (state: DaemonState, health: Record<string, unknown> | null) => mockDeps({
    exists: vi.fn((p: string) => p === STATE_FILE),
    readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
    isProcessAlive: vi.fn(() => true),
    fetch: vi.fn(async () => (health ? { ok: true, json: async () => health } : { ok: true })),
  });
  const RECORDED = { operator: "configured", terminal: "operator" } as const;
  const record = (extra: Partial<DaemonState> | Record<string, unknown> = {}): DaemonState =>
    ({ pid: 4181, port: 7433, db: "x.db", startedAt: "2026-11-29T18:00:00Z", bearerChecks: RECORDED, ...extra }) as DaemonState;

  it("status shows a record's checks when /healthz names that record's PID", async () => {
    const status = await getDaemonStatus(running(record(), { pid: 4181 }));
    expect(status).toMatchObject({ state: "running", pid: 4181, healthy: true, bearerChecks: RECORDED });
    expect(bearerChecksPhrase(statusBearerChecks(status))).toBe("operator configured, terminal uses the operator token");
  });

  it.each([
    ["/healthz names another PID", record(), { pid: 9999 }],
    ["/healthz names no PID", record(), null],
    ["the record predates the field", record({ bearerChecks: undefined }), { pid: 4181 }],
    ["the record's value isn't one of the labels", record({ bearerChecks: { operator: "yes", terminal: "absent" } }), { pid: 4181 }],
  ] as const)("status reads unknown, not absent, when %s", async (_case, state, health) => {
    const status = await getDaemonStatus(running(state as DaemonState, health));
    expect(status.state).toBe("running");
    expect(status.bearerChecks).toBeUndefined();
    expect(statusBearerChecks(status)).toEqual({ operator: "unknown", terminal: "unknown" });
    expect(bearerChecksPhrase(statusBearerChecks(status))).toMatch(/^unknown/);
  });

  it.each([
    "http://127.0.0.1:7433",
    "http://localhost:7433",
    "http://[::1]:7433",
  ])("status shows the recorded checks for %s when the port and PID match", async (url) => {
    process.env.OPENRIG_URL = url;
    const status = await getDaemonStatus(running(record(), { pid: 4181 }));
    expect(status.state).toBe("running");
    expect(statusBearerChecks(status)).toEqual(RECORDED);
    expect(status.pid).toBe(4181);
  });

  it.each([
    ["the port differs", "http://127.0.0.1:9999", { pid: 4181 }],
    ["the URL uses the HTTP default port instead of the recorded port", "http://127.0.0.1", { pid: 4181 }],
    ["the PID differs", "http://127.0.0.1:7433", { pid: 9999 }],
    ["the health response omits the PID", "http://127.0.0.1:7433", {}],
    ["the URL is remote", "http://daemon.example:7433", { pid: 4181 }],
  ] as const)("explicit URL status leaves the checks unknown when %s", async (_case, url, health) => {
    process.env.OPENRIG_URL = url;
    const deps = running(record(), health);
    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running");
    expect(statusBearerChecks(status)).toEqual({ operator: "unknown", terminal: "unknown" });
    expect(status.pid).toBeUndefined();
    if (url === "http://daemon.example:7433") expect(deps.readFile).not.toHaveBeenCalled();
  });

  it("explicit loopback status leaves the checks unknown without a local record", async () => {
    process.env.OPENRIG_URL = "http://127.0.0.1:7433";
    const deps = mockDeps({ fetch: vi.fn(async () => ({ ok: true, json: async () => ({ pid: 4181 }) })) });
    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running");
    expect(status.pid).toBeUndefined();
    expect(statusBearerChecks(status)).toEqual({ operator: "unknown", terminal: "unknown" });
  });

  it("says a check with no token lets its routes' requests through this check, and names an empty operator token", () => {
    expect(bearerChecksPhrase({ operator: "absent", terminal: "absent" }))
      .toBe("operator not configured, terminal not configured (a check with no token lets its routes' requests through this check)");
    expect(bearerChecksPhrase({ operator: "configured", terminal: "configured" })).toBe("operator configured, terminal configured");
    expect(bearerChecksPhrase({ operator: "empty", terminal: "configured" })).toBe("operator set to an empty value, terminal configured");
  });
});
