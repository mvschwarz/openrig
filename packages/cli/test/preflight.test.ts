import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import net from "node:net";
import { EventEmitter } from "node:events";
import { Command } from "commander";
import { SystemPreflight, buildWritableHomeCheck } from "../src/system-preflight.js";
import { ConfigStore } from "../src/config-store.js";
import { preflightCommand } from "../src/commands/preflight.js";
import type { DaemonStatus } from "../src/daemon-lifecycle.js";
import { denyDirectoryChildren, denyWindowsDirectoryCreation } from "../../daemon/test/helpers/directory-permissions.js";

function makeExec(tmuxMode: "healthy" | "missing" | "unhealthy" | "refused" = "healthy"): (cmd: string) => Promise<string> {
  return async (cmd: string) => {
    if (cmd === "tmux -V") {
      if (tmuxMode === "missing") throw new Error("command not found: tmux");
      if (tmuxMode === "refused") throw Object.assign(new Error("spawnSync /bin/sh EPERM"), { code: "EPERM" });
      return "tmux 3.6a";
    }
    if (cmd === "tmux list-sessions") {
      if (tmuxMode === "missing") throw new Error("command not found: tmux");
      if (tmuxMode === "unhealthy") throw new Error("server exited unexpectedly");
      return "";
    }
    if (cmd.includes("tmux")) return "tmux 3.6a";
    return "";
  };
}

function makeStatus(overrides?: Partial<DaemonStatus>): () => Promise<DaemonStatus> {
  return async () => ({ state: "stopped" as const, ...overrides });
}

describe("SystemPreflight", () => {
  let tmpDir: string;
  let savedVersion: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "preflight-"));
    savedVersion = process.version;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    Object.defineProperty(process, "version", { value: savedVersion, writable: true });
  });

  function createPreflight(opts?: {
    tmuxMode?: "healthy" | "missing" | "unhealthy" | "refused";
    configOverrides?: Record<string, unknown>;
    daemonStatus?: Partial<DaemonStatus>;
    pendingStart?: () => { pid?: number; host?: string; port?: number } | undefined;
  }) {
    const configPath = join(tmpDir, "config.json");
    const config = new ConfigStore(configPath);
    // Point writable paths to tmpDir
    const homeDir = join(tmpDir, ".openrig");
    mkdirSync(homeDir, { recursive: true });

    return new SystemPreflight({
      exec: makeExec(opts?.tmuxMode ?? "healthy"),
      configStore: config,
      getDaemonStatus: makeStatus(opts?.daemonStatus),
      ...(opts?.pendingStart ? { pendingStart: opts.pendingStart } : {}),
      riggedHome: homeDir,
    });
  }

  // Test 1
  it.each(["database", "transcripts"])("refuses an unwritable nested %s directory even when its home is writable", (kind) => {
    const home = join(tmpDir, "nested-home"), database = join(home, "database"), transcripts = join(home, "transcripts");
    mkdirSync(database, { recursive: true }); mkdirSync(transcripts);
    const config = new ConfigStore(join(tmpDir, "config.json")).resolve();
    config.db.path = join(database, "openrig.sqlite"); config.transcripts.path = transcripts;
    const denied = kind === "database" ? database : transcripts;
    const restore = denyDirectoryChildren(denied);
    try {
      expect(buildWritableHomeCheck(config, home)).toMatchObject({ ok: false, error: expect.stringContaining(denied) });
      expect(readdirSync(denied)).toEqual([]);
    } finally { restore(); }
    expect(buildWritableHomeCheck(config, home)).toMatchObject({ ok: true });
    expect(readdirSync(database)).toEqual([]); expect(readdirSync(transcripts)).toEqual([]);
  });

  it("all checks pass → ready: true", async () => {
    const pf = createPreflight();
    // Use port 0 to avoid collisions with any running daemon
    const result = await pf.run({ port: 0 });
    expect(result.ready).toBe(true);
    expect(result.checks.every((c) => c.ok)).toBe(true);
  });

  // Test 2
  it("Node version below 22 → ready: false with guidance", async () => {
    Object.defineProperty(process, "version", { value: "v18.19.0", writable: true });
    const pf = createPreflight();
    const result = await pf.run({ port: 0 });
    expect(result.ready).toBe(false);
    const nodeCheck = result.checks.find((c) => c.name === "node_version");
    expect(nodeCheck!.ok).toBe(false);
    expect(nodeCheck!.error).toContain("v18.19.0");
    expect(nodeCheck!.fix).toContain("Node 22 or 24");
  });

  it.each([
    ["v20.20.2", false, false],
    ["v22.22.1", true, false],
    ["v23.11.1", false, false],
    ["v24.21.0", true, false],
    ["v25.8.0", false, false],
    ["v26.1.0", true, true],
  ] as const)("Node %s → node_version ok=%s, warning=%s", async (version, ok, warned) => {
    Object.defineProperty(process, "version", { value: version, writable: true });
    const result = await createPreflight().run({ port: 0 });
    const nodeCheck = result.checks.find((c) => c.name === "node_version")!;
    expect(nodeCheck.ok).toBe(ok);
    expect(Boolean(nodeCheck.warning)).toBe(warned);
    if (!ok) expect(nodeCheck.fix).toContain("Node 22 or 24");
    if (warned) expect(nodeCheck.warning).toContain("untested");
  });

  // Test 3
  it("tmux missing → ready: false with guidance", async () => {
    const pf = createPreflight({ tmuxMode: "missing" });
    const result = await pf.run({ port: 0 });
    expect(result.ready).toBe(false);
    const tmuxCheck = result.checks.find((c) => c.name === "tmux");
    expect(tmuxCheck!.ok).toBe(false);
    expect(tmuxCheck!.error).toContain("not found");
    expect(tmuxCheck!.fix).toContain(process.platform === "win32" ? "Install psmux" : "install tmux");
  });

  // A Codex sandbox refused the probe's process: "not found" with install advice sent the agent the wrong way.
  it("tmux refused permission to run → ready: false, says so, no install advice", async () => {
    const pf = createPreflight({ tmuxMode: "refused" });
    const result = await pf.run({ port: 0 });
    expect(result.ready).toBe(false);
    const tmuxCheck = result.checks.find((c) => c.name === "tmux");
    expect(tmuxCheck!.ok).toBe(false);
    expect(tmuxCheck!.error).toBe("tmux couldn't be run from this shell (spawnSync /bin/sh EPERM).");
    expect(tmuxCheck!.fix).not.toContain("brew install");
  });

  it("tmux installed but default control socket unhealthy → ready: false with guidance", async () => {
    const pf = createPreflight({ tmuxMode: "unhealthy" });
    const result = await pf.run({ port: 0 });

    expect(result.ready).toBe(false);
    const tmuxCheck = result.checks.find((c) => c.name === "tmux");
    expect(tmuxCheck!.ok).toBe(false);
    expect(tmuxCheck!.error).toContain("control socket");
    expect(tmuxCheck!.reason).toContain("server exited unexpectedly");
    expect(tmuxCheck!.fix).toContain("restart the default tmux server");
  });

  // Test 4
  it("OpenRig home not writable → ready: false with guidance", async () => {
    const readonlyDir = join(tmpDir, "readonly-home");
    mkdirSync(readonlyDir);
    const restore = denyDirectoryChildren(readonlyDir);
    try {
      const pf = new SystemPreflight({
        exec: makeExec(),
        configStore: new ConfigStore(join(tmpDir, "config.json")),
        getDaemonStatus: makeStatus(),
        riggedHome: join(readonlyDir, "nested"),
      });
      const result = await pf.run({ port: 0 });
      expect(result.ready).toBe(false);
      const homeCheck = result.checks.find((c) => c.name === "writable_home");
      expect(homeCheck!.ok).toBe(false);
      expect(homeCheck!.fix).toContain("permissions");
    } finally { restore(); }
  });

  it.runIf(process.platform === "win32")("refuses an existing home whose DACL denies new files instead of trusting W_OK", async () => {
    const home = join(tmpDir, "existing-denied"); mkdirSync(home);
    const restore = denyWindowsDirectoryCreation(home);
    try {
      const pf = new SystemPreflight({ exec: makeExec(), configStore: new ConfigStore(join(tmpDir, "config.json")), getDaemonStatus: makeStatus(), riggedHome: home });
      const result = await pf.run();
      expect(result.checks.find(check => check.name === "writable_home")).toMatchObject({ ok: false });
      expect(readdirSync(home)).toEqual([]);
    } finally { restore(); }
  });

  // Test 5
  it("port in use → ready: false with guidance", async () => {
    // Start a server on a known port
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;

    const pf = createPreflight();
    const result = await pf.run({ port });
    server.close();

    expect(result.ready).toBe(false);
    const portCheck = result.checks.find((c) => c.name === "port_available");
    expect(portCheck!.ok).toBe(false);
    expect(portCheck!.error).toContain(String(port));
    expect(portCheck!.fix).toContain("rig config set daemon.port");
  });

  // A start that ended pending leaves its child listening, and status may read a dead PID's leftover daemon.json as
  // stale: the start must still reach the finish, which checks that child before anything else.
  it("lets a start reservation's own child hold its launch port", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const pf = createPreflight({ daemonStatus: { state: "stale" }, pendingStart: () => ({ pid: 5151, host: "127.0.0.1", port }) });
    const result = await pf.run({ port, host: "127.0.0.1" });
    server.close();
    expect(result.ready).toBe(true);
    // The finish says what it waits for; this check adds no text that start would never print.
    expect(result.checks.find((c) => c.name === "port_available")).toEqual({ name: "port_available", ok: true });
  });

  // While a reservation stands, this start only finishes that launch (at the launch's own endpoint) or is refused by it,
  // so the port it would choose for a new launch can't block the finish.
  it.each([
    ["at another port", (port: number) => ({ pid: 5151, host: "127.0.0.1", port: port + 1 })],
    ["at another host", (port: number) => ({ pid: 5151, host: "127.0.0.2", port })],
    ["that records no endpoint", () => ({ pid: 5151 })],
  ] as const)("lets a start through to the finish with a standing start reservation %s", async (_case, reservation) => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const pf = createPreflight({ daemonStatus: { state: "stale" }, pendingStart: () => reservation(port) });
    const result = await pf.run({ port, host: "127.0.0.1" });
    server.close();
    expect(result.ready).toBe(true);
    expect(result.checks.find((c) => c.name === "port_available")).toEqual({ name: "port_available", ok: true });
  });

  it.each([
    ["with no start reservation", () => undefined],
    ["with a start reservation that can't be read", () => { throw new Error("unreadable"); }],
  ] as const)("still refuses an occupied port %s", async (_case, reservation) => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const pf = createPreflight({ daemonStatus: { state: "stale" }, pendingStart: () => reservation(port) });
    const result = await pf.run({ port, host: "127.0.0.1" });
    server.close();
    expect(result.ready).toBe(false);
    expect(result.checks.find((c) => c.name === "port_available")).toMatchObject({ ok: false, error: expect.stringContaining(String(port)) });
  });

  it.each(["EPERM", "EACCES"])("does not say a blocked port probe is available (%s)", async (code) => {
    const socket = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(), destroy: vi.fn(),
      connect() { queueMicrotask(() => socket.emit("error", Object.assign(new Error("blocked"), { code }))); },
    });
    const constructor = vi.spyOn(net, "Socket").mockImplementation(function () { return socket as unknown as net.Socket; });
    try {
      const result = await createPreflight().run({ port: 7433 });
      expect(result.ready).toBe(true);
      expect(result.checks.find((c) => c.name === "port_available")).toMatchObject({ ok: true, warning: expect.stringContaining(code) });
      expect(result.checks.find((c) => c.name === "port_available")!.warning).toContain("could not be checked");
    } finally { constructor.mockRestore(); }
  });

  it("warns when a recorded daemon on the same endpoint has a blocked probe", async () => {
    const pf = createPreflight({ daemonStatus: { state: "running", port: 7433, host: "127.0.0.1", probeErrorCode: "EPERM" } });
    const result = await pf.run({ port: 7433, host: "127.0.0.1" });
    expect(result.checks.find((c) => c.name === "port_available")).toMatchObject({ ok: true, warning: expect.stringContaining("EPERM") });
  });

  // Test 6
  it("port check skipped when daemon running on same host:port", async () => {
    const pf = createPreflight({
      daemonStatus: { state: "running", port: 7433, host: "127.0.0.1", healthy: true },
    });
    // A regressed skip would fail at construction before it could reach any socket.
    const constructor = vi.spyOn(net, "Socket").mockImplementation(function () {
      throw new Error("same-endpoint preflight must not construct a probe socket");
    });
    try {
      const result = await pf.run({ port: 7433, host: "127.0.0.1" });
      const portCheck = result.checks.find((c) => c.name === "port_available");
      expect(portCheck).toMatchObject({ ok: true });
      expect(constructor).not.toHaveBeenCalled();
    } finally {
      constructor.mockRestore();
    }
  });

  // Test 7
  it("port check NOT skipped when daemon running on different host:port", async () => {
    // Daemon running on 127.0.0.1:7433 but checking 10.0.0.5:7433
    const pf = createPreflight({
      daemonStatus: { state: "running", port: 7433, host: "127.0.0.1", healthy: true },
    });
    // A deterministic refusal proves the requested endpoint without dialing it.
    const socket = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(),
      destroy: vi.fn(),
      connect: vi.fn((_port: number, _host: string) => {
        queueMicrotask(() => socket.emit("error", Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" })));
      }),
    });
    const constructor = vi.spyOn(net, "Socket").mockImplementation(function () { return socket as unknown as net.Socket; });
    try {
      const result = await pf.run({ port: 7433, host: "10.0.0.5" });
      const portCheck = result.checks.find((c) => c.name === "port_available");
      expect(portCheck).toMatchObject({ ok: true });
      expect(constructor).toHaveBeenCalledTimes(1);
      expect(socket.connect).toHaveBeenCalledTimes(1);
      expect(socket.connect).toHaveBeenCalledWith(7433, "10.0.0.5");
      expect(socket.destroy).toHaveBeenCalledTimes(1);
    } finally {
      constructor.mockRestore();
    }
  });

  // Test 8
  it("multiple failures reported together (additive)", async () => {
    Object.defineProperty(process, "version", { value: "v18.19.0", writable: true });
    const pf = createPreflight({ tmuxMode: "missing" });
    const result = await pf.run({ port: 0 });
    expect(result.ready).toBe(false);
    const failedChecks = result.checks.filter((c) => !c.ok);
    expect(failedChecks.length).toBeGreaterThanOrEqual(2);
  });

  // Test 10
  it("port override takes precedence over config", async () => {
    const pf = createPreflight();
    // Config default is 7433, override to 0 (always available)
    const result = await pf.run({ port: 0 });
    const portCheck = result.checks.find((c) => c.name === "port_available");
    expect(portCheck!.ok).toBe(true);
  });
});

// CLI command tests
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

describe("Preflight CLI", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "preflight-cli-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // Test 9 (--json)
  it.runIf(process.platform === "win32")("derives a native database parent without treating the existing database file as its home", async () => {
    const home = join(tmpDir, "native home 中文"), database = join(home, "openrig.sqlite");
    mkdirSync(home);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(database, "");
    const configPath = join(tmpDir, "native-config.json");
    writeFileSync(configPath, JSON.stringify({ db: { path: database }, transcripts: { path: join(tmpDir, "transcripts") }, daemon: { port: 0 } }));
    const prog = new Command(); prog.exitOverride();
    prog.addCommand(preflightCommand({ exec: makeExec(), configPath, getDaemonStatus: makeStatus() }));
    const { logs, exitCode } = await captureLogs(async () => { await prog.parseAsync(["node", "rig", "preflight", "--json"]); });
    const result = JSON.parse(logs.join("\n"));
    expect(result.checks.find((check: { name: string }) => check.name === "writable_home")).toMatchObject({ ok: true });
    expect(result.ready).toBe(true);
    expect(exitCode).toBeUndefined();
  });

  it("rig preflight --json prints structured result", async () => {
    const homeDir = join(tmpDir, ".openrig");
    mkdirSync(homeDir, { recursive: true });
    // Set port to 0 to avoid collisions
    const configPath = join(tmpDir, "config.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(configPath, JSON.stringify({ daemon: { port: 0 } }));
    const cmd = preflightCommand({
      exec: makeExec(),
      configPath,
      riggedHome: homeDir,
      getDaemonStatus: makeStatus(),
    });
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(cmd);

    const { logs } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "preflight", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.ready).toBe(true);
    expect(Array.isArray(parsed.checks)).toBe(true);
  });

  // Test 11
  it("rig preflight prints check marks and exits 0 on pass", async () => {
    const homeDir = join(tmpDir, ".openrig");
    mkdirSync(homeDir, { recursive: true });
    const configPath2 = join(tmpDir, "config2.json");
    const { writeFileSync: wf } = await import("node:fs");
    wf(configPath2, JSON.stringify({ daemon: { port: 0 } }));
    const cmd = preflightCommand({
      exec: makeExec(),
      configPath: configPath2,
      riggedHome: homeDir,
      getDaemonStatus: makeStatus(),
    });
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(cmd);

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "preflight"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("✓");
    expect(output).toContain("passed");
    expect(exitCode).toBeUndefined(); // 0 / not set
  });

  // Test 12: simulates daemon start / rig up aborting on preflight failure
  // The actual daemon.ts and up.ts commands run the same SystemPreflight.run() check
  // and abort on !result.ready — this test proves that flow via the preflight command
  it("preflight failure causes abort with exit code 1 (same flow as daemon start/up)", async () => {
    const homeDir = join(tmpDir, ".openrig");
    mkdirSync(homeDir, { recursive: true });
    // Create a server on a known port to trigger port-in-use
    const server = (await import("node:net")).createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const usedPort = (server.address() as net.AddressInfo).port;
    const configPath = join(tmpDir, "config-port.json");
    const { writeFileSync: wf2 } = await import("node:fs");
    wf2(configPath, JSON.stringify({ daemon: { port: usedPort } }));

    const cmd = preflightCommand({
      exec: makeExec(),
      configPath,
      riggedHome: homeDir,
      getDaemonStatus: makeStatus(),
    });
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(cmd);

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "preflight"]);
    });
    server.close();
    const output = logs.join("\n");
    expect(output).toContain("✗");
    expect(output).toContain("port");
    expect(exitCode).toBe(1);
  });

  // Test 13
  it("rig preflight with failure prints three-part error and exits 1", async () => {
    const homeDir = join(tmpDir, ".openrig");
    mkdirSync(homeDir, { recursive: true });
    const configPath = join(tmpDir, "config.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(configPath, JSON.stringify({ daemon: { port: 0 } }));
    const cmd = preflightCommand({
      exec: makeExec("missing"),
      configPath,
      riggedHome: homeDir,
      getDaemonStatus: makeStatus(),
    });
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(cmd);

    const { logs, exitCode } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "preflight"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("✗");
    expect(output).toContain("Fix:");
    expect(exitCode).toBe(1);
  });
});
