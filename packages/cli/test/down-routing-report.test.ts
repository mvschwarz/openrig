// #5017: rig down shows what depends on the rig's seats before it stops them, report-only. Whatever happens to that
// report (a throw, a timeout, an unreadable, partial or mismatched answer), rig down's stdout, stderr and exit code are
// byte for byte what they are with the report turned off (#5129 combined round: literal silence on failure).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { downCommand } from "../src/commands/down.js";
import { ROUTING_REPORT_TIMEOUT_MS, parseRoutingReport, readRoutingReport } from "../src/routing-report.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type DaemonState, type LifecycleDeps } from "../src/daemon-lifecycle.js";

type Mode = "absent" | "report" | "error-500" | "error-503" | "malformed" | "not-json" | "reset" | "hang" | "client-throws"
  | "client-throws-sync" | "retry" | "partial" | "wrong-rig" | "host-scope";

const REPORT = {
  scope: "rig", rigId: "rig-1", unavailable: [],
  findings: [
    { kind: "state", code: "top-level", seat: "orch-lead@team", message: "orch-lead@team is a top-level seat: no delegation parent and no escalates_to edge, so escalations about it take this host's usual route." },
    { kind: "dependency", code: "return-routes", seat: "orch-lead@team", message: "7 open rows carry a return route to orch-lead@team, which this rig down stops: their questions and their seats' prompts go there.",
      action: "Finish, hand off or cancel these rows, or keep the seat running. No command changes a row's return route.",
      rows: ["q1", "q2", "q3", "q4", "q5"], count: 7 },
  ],
};

const OUTCOMES = [
  { label: "clean stop", body: { errors: [], alreadyStopped: false, deleted: false }, exit: undefined },
  { label: "teardown errors", body: { errors: ["Kill failed for session 'a@team': timeout"], alreadyStopped: false, deleted: false }, exit: 2 },
  { label: "already stopped", body: { errors: [], alreadyStopped: true, deleted: false }, exit: 1 },
] as const;

describe("rig down's routing report never changes the stop", () => {
  let server: http.Server;
  let port: number;
  let mode: Mode = "absent";
  let outcome: Record<string, unknown> = OUTCOMES[0].body;
  let events: string[] = [];
  const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

  beforeAll(async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    server = http.createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      const json = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.url?.startsWith("/api/routing-dependencies")) {
        events.push(`routing:${req.url}`);
        if (mode === "absent") return json(404, { error: "not found" });
        if (mode === "report") return json(200, REPORT);
        if (mode === "error-500") return json(500, { error: "boom" });
        if (mode === "error-503") return json(503, { error: "routing_report_unavailable", why: "timeout" });
        if (mode === "partial") return json(200, { ...REPORT, unavailable: ["open rows"] });
        if (mode === "wrong-rig") return json(200, { ...REPORT, rigId: "some-other-rig" });
        if (mode === "host-scope") return json(200, { scope: "host", findings: REPORT.findings, unavailable: [] });
        if (mode === "malformed") return json(200, { scope: "rig", findings: "not a list", unavailable: [] });
        if (mode === "not-json") { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("<html>"); return; }
        if (mode === "reset") { req.socket.destroy(); return; }
        if (mode === "hang") return; // never answers
        return json(404, { error: "not found" });
      }
      if (req.url === "/api/down" && req.method === "POST") {
        events.push("down");
        return json(200, { rigId: "rig-1", sessionsKilled: 2, snapshotId: null, deleteBlocked: false, ...outcome });
      }
      return json(404, { error: "not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
    if (stdinTTY) Object.defineProperty(process.stdin, "isTTY", stdinTTY);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  });
  beforeEach(() => { mode = "absent"; outcome = OUTCOMES[0].body; events = []; });
  afterEach(() => { vi.unstubAllEnvs(); });

  function lifecycle(): LifecycleDeps {
    return {
      spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never), fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(() => true),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify({ pid: 123, port, db: "t.sqlite", startedAt: "2026-12-18T00:00:00Z" } as DaemonState) : null),
      writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn((p: string) => p === STATE_FILE), mkdirp: vi.fn(),
      openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
    };
  }

  /** One `rig down rig-1` run: stdout and stderr apart, the exit code, and the order of daemon requests. */
  async function run(args: string[] = [], options: { disabled?: boolean } = {}) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExit = process.exitCode;
    process.exitCode = undefined;
    events = []; // each run reports only its own requests (a test makes a baseline run first)
    console.log = (...a: unknown[]) => { stdout.push(a.join(" ")); };
    console.error = (...a: unknown[]) => { stderr.push(a.join(" ")); };
    const clientFactory = (url: string) => {
      const client = mode === "retry"
        ? new DaemonClient(url, { fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) =>
          String(input).includes("/api/routing-dependencies")
            ? Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))
            : fetch(input, init)) as typeof fetch })
        : new DaemonClient(url);
      const get = client.get.bind(client);
      client.get = ((path: string, options?: Parameters<typeof client.get>[1]) => {
        if (path.startsWith("/api/routing-dependencies") && mode === "client-throws") return Promise.reject(new Error("injected failure"));
        if (path.startsWith("/api/routing-dependencies") && mode === "client-throws-sync") throw new Error("injected synchronous failure");
        return get(path, options);
      }) as typeof client.get;
      return client;
    };
    try {
      const program = new Command();
      program.exitOverride();
      program.addCommand(downCommand({ lifecycleDeps: lifecycle(), clientFactory, routingReportTimeoutMs: 300,
        ...(options.disabled ? { routingReport: false } : {}) }));
      await program.parseAsync(["down", "rig-1", ...args], { from: "user" });
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    const exitCode = process.exitCode;
    process.exitCode = origExit;
    return { stdout, stderr, exitCode, events: [...events] };
  }

  for (const o of OUTCOMES) {
    describe(o.label, () => {
      it("shows the report on stderr before the stop, with stdout and exit code unchanged", async () => {
        outcome = o.body;
        const baseline = await run([], { disabled: true });
        expect(baseline.events).toEqual(["down"]);
        // A daemon without the route says nothing either: byte for byte the disabled run.
        const absent = await run();
        expect(absent.stdout).toEqual(baseline.stdout);
        expect(absent.stderr).toEqual(baseline.stderr);
        expect(absent.exitCode).toBe(baseline.exitCode);
        mode = "report";
        const shown = await run();
        expect(shown.stdout).toEqual(baseline.stdout);
        expect(shown.exitCode).toBe(o.exit);
        expect(baseline.exitCode).toBe(o.exit);
        expect(shown.events).toEqual(["routing:/api/routing-dependencies?rigId=rig-1", "down"]);
        // The daemon without the route: nothing is said about the report at all.
        expect(baseline.stderr.some((line) => /routing|depends/i.test(line))).toBe(false);
        // Right after the agent facts that already come before the stop; anything the stop itself says stays after.
        expect(baseline.stderr[0]).toMatch(/^Before stopping rig-1: /);
        expect(shown.stderr).toEqual([
          baseline.stderr[0],
          "What depends on rig-1's seats (report only; nothing is changed or rerouted):",
          `  ${REPORT.findings[0]!.message}`,
          `  ${REPORT.findings[1]!.message}`,
          `    Possible action: ${REPORT.findings[1]!.action}`,
          "    Rows: q1, q2, q3, q4, q5, and 2 more",
          ...baseline.stderr.slice(1),
        ]);
      });

      it.each(["error-500", "error-503", "malformed", "not-json", "reset", "hang", "client-throws", "client-throws-sync",
        "retry", "partial", "wrong-rig", "host-scope"] as const)(
        "a failed, partial or mismatched report (%s) prints nothing extra: stdout, stderr and exit equal the disabled run", async (failure) => {
          outcome = o.body;
          const baseline = await run([], { disabled: true });
          mode = failure;
          const started = Date.now();
          const failed = await run();
          expect(Date.now() - started).toBeLessThan(2_000);
          expect(failed.events.filter((e) => e === "down")).toEqual(["down"]);
          expect(failed.stdout).toEqual(baseline.stdout);
          expect(failed.stderr).toEqual(baseline.stderr);
          expect(failed.exitCode).toBe(baseline.exitCode);
          expect(failed.exitCode).toBe(o.exit);
          // Nothing arrives late either: no delayed worker, retry or timer output after the command returned.
          await new Promise((resolve) => setTimeout(resolve, 400));
          expect(failed.stderr).toEqual(baseline.stderr);
        });
    });
  }

  it("a retried report failure writes no client retry lines, and no note: the output is the disabled run's", async () => {
    const home = mkdtempSync(join(tmpdir(), "openrig-down-routing-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ transport: { retryBaseMs: 2, retryAttempts: 3 } }));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_URL", "");
    vi.stubEnv("RIGGED_URL", "");
    vi.stubEnv("OPENRIG_TRANSPORT_LOCAL_USER_GUARD", "false");
    const stderrWrites = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const baseline = await run([], { disabled: true });
      mode = "retry";
      const failed = await run();
      expect(failed.stdout).toEqual(baseline.stdout);
      expect(failed.exitCode).toBe(baseline.exitCode);
      expect(failed.events.filter((event) => event === "down")).toEqual(["down"]);
      expect(failed.stderr).toEqual(baseline.stderr);
      expect(stderrWrites).not.toHaveBeenCalled();
    } finally {
      stderrWrites.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("over --host: only the report GET asks for quiet retries, and --delete is carried to the report", async () => {
    const { serve } = await import("@hono/node-server");
    const { Hono } = await import("hono");
    const app = new Hono();
    app.get("/api/ps", c => c.json([{ rigId: "remote-rig-id", name: "remote-rig" }]));
    app.get("/api/routing-dependencies", c => c.json({ ...REPORT, rigId: "remote-rig-id" }));
    app.post("/api/down", c => c.json({ rigId: "remote-rig-id", sessionsKilled: 1, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [] }));
    const remote = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!remote.listening) await new Promise<void>(resolve => remote.once("listening", resolve));
    const url = `http://127.0.0.1:${(remote.address() as { port: number }).port}`;
    const calls: Array<{ method: string; path: string; quiet: boolean }> = [];
    const clientFactory = (u: string) => {
      const client = new DaemonClient(u);
      const get = client.get.bind(client);
      const post = client.post.bind(client);
      client.get = ((path: string, options?: Parameters<typeof client.get>[1]) => {
        calls.push({ method: "GET", path, quiet: options?.suppressRetryLog === true });
        return get(path, options);
      }) as typeof client.get;
      client.post = ((path: string, body: unknown, options?: Parameters<typeof client.post>[2]) => {
        calls.push({ method: "POST", path, quiet: options?.suppressRetryLog === true });
        return post(path, body, options);
      }) as typeof client.post;
      return client;
    };
    const runRemote = async (args: string[]) => {
      calls.length = 0;
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const origExit = process.exitCode;
      try {
        const program = new Command();
        program.exitOverride();
        program.addCommand(downCommand({
          lifecycleDeps: { readFile: () => null } as never, clientFactory,
          hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "h1", transport: "http", url }] } }),
        } as never));
        await program.parseAsync(["down", "remote-rig", "--host", "h1", ...args], { from: "user" });
        return [...calls];
      } finally {
        process.exitCode = origExit;
        log.mockRestore();
        err.mockRestore();
      }
    };
    try {
      const ordinary = await runRemote([]);
      const report = ordinary.filter((call) => call.path.startsWith("/api/routing-dependencies"));
      expect(report).toEqual([{ method: "GET", path: "/api/routing-dependencies?rigId=remote-rig-id", quiet: true }]);
      expect(ordinary.filter((call) => call.quiet)).toEqual(report);
      expect(ordinary.some((call) => call.method === "POST" && call.path === "/api/down" && !call.quiet)).toBe(true);
      const deleting = await runRemote(["--delete"]);
      expect(deleting.filter((call) => call.path.startsWith("/api/routing-dependencies")))
        .toEqual([{ method: "GET", path: "/api/routing-dependencies?rigId=remote-rig-id&delete=1", quiet: true }]);
    } finally {
      (remote as unknown as http.Server).closeAllConnections();
      await new Promise<void>(resolve => remote.close(() => resolve()));
    }
  });

  it("over --host: the remote daemon's report is shown; an older daemon's plain 404 and a 500 print nothing extra", async () => {
    const { serve } = await import("@hono/node-server");
    const { Hono } = await import("hono");
    let remoteMode: "report" | "unmounted" | "error" = "report";
    const app = new Hono();
    app.get("/api/ps", c => c.json([{ rigId: "remote-rig-id", name: "remote-rig" }]));
    app.get("/api/routing-dependencies", c => remoteMode === "report" ? c.json({ ...REPORT, rigId: "remote-rig-id" })
      : remoteMode === "error" ? c.json({ error: "boom" }, 500) : c.notFound());
    app.post("/api/down", c => c.json({ rigId: "remote-rig-id", sessionsKilled: 1, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [] }));
    const remote = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!remote.listening) await new Promise<void>(resolve => remote.once("listening", resolve));
    const url = `http://127.0.0.1:${(remote.address() as { port: number }).port}`;
    const runRemote = async (disabled = false) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...a) => { stdout.push(a.join(" ")); });
      const err = vi.spyOn(console, "error").mockImplementation((...a) => { stderr.push(a.join(" ")); });
      const origExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const program = new Command();
        program.exitOverride();
        program.addCommand(downCommand({
          lifecycleDeps: { readFile: () => null } as never, clientFactory: (u: string) => new DaemonClient(u),
          hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "h1", transport: "http", url }] } }),
          ...(disabled ? { routingReport: false } : {}),
        } as never));
        await program.parseAsync(["down", "remote-rig", "--host", "h1"], { from: "user" });
        return { stdout, stderr, exitCode: process.exitCode };
      } finally {
        process.exitCode = origExit;
        log.mockRestore();
        err.mockRestore();
      }
    };
    try {
      const baseline = await runRemote(true);
      expect(baseline.stderr.some((line) => /routing|depends/i.test(line))).toBe(false);
      // The remote daemon without the route is the same as no report at all.
      remoteMode = "unmounted";
      const unmounted = await runRemote();
      expect(unmounted.stdout).toEqual(baseline.stdout);
      expect(unmounted.stderr).toEqual(baseline.stderr);
      expect(unmounted.exitCode).toBe(baseline.exitCode);
      remoteMode = "report";
      const shown = await runRemote();
      expect(shown.stdout).toEqual(baseline.stdout);
      expect(shown.exitCode).toBe(baseline.exitCode);
      expect(shown.stderr).toContain("What depends on remote-rig-id's seats (report only; nothing is changed or rerouted):");
      remoteMode = "error";
      const failed = await runRemote();
      expect(failed.stdout).toEqual(baseline.stdout);
      expect(failed.exitCode).toBe(baseline.exitCode);
      expect(failed.stderr).toEqual(baseline.stderr);
    } finally {
      (remote as unknown as http.Server).closeAllConnections();
      await new Promise<void>(resolve => remote.close(() => resolve()));
    }
  });

  // #5129 CodeRabbit F2: with the sender's origin unknown, each client prints "Origin instance unknown" on its first successful
  // request. The advisory report GET gets its own client over --host, so a 200 answer that is then discarded (partial, wrong
  // rig, not a report) must not add that line; the actual operations keep theirs, as they do with the report turned off.
  it("over --host with an unknown origin: a discarded report adds no stderr line, and the stop's own warnings stay", async () => {
    const { serve } = await import("@hono/node-server");
    const { Hono } = await import("hono");
    let remoteMode: "partial" | "wrong-rig" | "malformed" | "report" = "partial";
    const app = new Hono();
    app.get("/api/ps", c => c.json([{ rigId: "remote-rig-id", name: "remote-rig" }]));
    app.get("/api/routing-dependencies", c => remoteMode === "partial" ? c.json({ ...REPORT, rigId: "remote-rig-id", unavailable: ["open rows"] })
      : remoteMode === "wrong-rig" ? c.json({ ...REPORT, rigId: "some-other-rig" })
      : remoteMode === "malformed" ? c.json({ scope: "rig", findings: "not a list", unavailable: [] })
      : c.json({ ...REPORT, rigId: "remote-rig-id" }));
    app.post("/api/down", c => c.json({ rigId: "remote-rig-id", sessionsKilled: 1, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [] }));
    const remote = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    if (!remote.listening) await new Promise<void>(resolve => remote.once("listening", resolve));
    const url = `http://127.0.0.1:${(remote.address() as { port: number }).port}`;
    // A seat identity without an origin, and no durable origin on this machine: the origin is unknown.
    const home = mkdtempSync(join(tmpdir(), "openrig-down-origin-"));
    vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("OPENRIG_DB", join(home, "absent.sqlite")); vi.stubEnv("RIGGED_DB", "");
    vi.stubEnv("OPENRIG_URL", ""); vi.stubEnv("RIGGED_URL", ""); vi.stubEnv("OPENRIG_SESSION_NAME", "rig-admin@ops");
    const runRemote = async (disabled = false) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...a) => { stdout.push(a.join(" ")); });
      const err = vi.spyOn(console, "error").mockImplementation((...a) => { stderr.push(a.join(" ")); });
      const origExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const program = new Command();
        program.exitOverride();
        program.addCommand(downCommand({
          lifecycleDeps: { readFile: () => null } as never, clientFactory: (u: string) => new DaemonClient(u),
          hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "h1", transport: "http", url }] } }),
          ...(disabled ? { routingReport: false } : {}),
        } as never));
        await program.parseAsync(["down", "remote-rig", "--host", "h1"], { from: "user" });
        return { stdout, stderr, exitCode: process.exitCode };
      } finally {
        process.exitCode = origExit;
        log.mockRestore();
        err.mockRestore();
      }
    };
    try {
      const baseline = await runRemote(true);
      // The actual operations (rig lookup, teardown) still say the origin is unknown, as before.
      expect(baseline.stderr.filter((line) => line.includes("Origin instance unknown")).length).toBeGreaterThan(0);
      for (const mode of ["partial", "wrong-rig", "malformed"] as const) {
        remoteMode = mode;
        const result = await runRemote();
        expect(result.stdout, mode).toEqual(baseline.stdout);
        expect(result.stderr, mode).toEqual(baseline.stderr);
        expect(result.exitCode, mode).toBe(baseline.exitCode);
      }
      // A shown report still adds only its own text: the warnings are the baseline's, none extra.
      remoteMode = "report";
      const shown = await runRemote();
      expect(shown.stderr.filter((line) => line.includes("Origin instance unknown")))
        .toEqual(baseline.stderr.filter((line) => line.includes("Origin instance unknown")));
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
      (remote as unknown as http.Server).closeAllConnections();
      await new Promise<void>(resolve => remote.close(() => resolve()));
    }
  });

  it("--json reads no report and prints exactly what it did before", async () => {
    const baseline = await run(["--json"]);
    mode = "report";
    const withReport = await run(["--json"]);
    expect(withReport.events).toEqual(["down"]);
    expect(withReport.stdout).toEqual(baseline.stdout);
    expect(withReport.stderr).toEqual(baseline.stderr);
    expect(withReport.exitCode).toBe(baseline.exitCode);
  });
});

describe("the routing report's budget and binding (#5129 combined round)", () => {
  it("waits at most one second for the report, body included, at the default budget", async () => {
    expect(ROUTING_REPORT_TIMEOUT_MS).toBe(1_000);
    // A read whose headers have arrived but whose body never ends looks, to the budget, like a read that never resolves:
    // the budget covers the whole read function, body included. End to end, the body-stall case in
    // down-routing-differential.test.ts runs it through a real HTTP body in a real process.
    const started = Date.now();
    const result = await readRoutingReport(() => new Promise<unknown>(() => {}));
    const elapsed = Date.now() - started;
    expect(result).toEqual({ ok: false, why: "no answer within 1 s" });
    expect(elapsed).toBeGreaterThanOrEqual(950);
    expect(elapsed).toBeLessThan(1_500);
  });

  it("accepts a report only for the scope and rig asked for", () => {
    const rig = { scope: "rig", rigId: "rig-1", findings: [], unavailable: [] };
    expect(parseRoutingReport(rig, { scope: "rig", rigId: "rig-1" })).toEqual(rig);
    expect(parseRoutingReport(rig, { scope: "rig", rigId: "rig-2" })).toBeNull();
    expect(parseRoutingReport(rig, { scope: "host" })).toBeNull();
    expect(parseRoutingReport({ scope: "host", findings: [], unavailable: [] }, { scope: "rig", rigId: "rig-1" })).toBeNull();
  });

  it("refuses an answer over its size cap", () => {
    const big = { scope: "host", findings: [], unavailable: Array.from({ length: 20_000 }, (_, i) => `part ${i} ${"x".repeat(80)}`) };
    expect(parseRoutingReport(big, { scope: "host" })).toBeNull();
  });
});
