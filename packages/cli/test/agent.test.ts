import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import path from "node:path";
import { Command } from "commander";
import { agentCommand, type AgentDeps } from "../src/commands/agent.js";
import { DaemonClient } from "../src/client.js";
import { agentsRoutes } from "../../daemon/src/routes/agents.js";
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

function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try { await fn(); } finally {
      console.log = origLog;
      console.error = origErr;
    }
    const exitCode = process.exitCode;
    process.exitCode = origExitCode;
    resolve({ logs, exitCode });
  });
}

function runningState(port: number): DaemonState {
  return { pid: 123, port, db: "test.sqlite", startedAt: "2026-03-29T00:00:00Z" };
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

function createMockDaemon() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");

    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    // POST /api/agents/validate
    if (req.method === "POST" && url.pathname === "/api/agents/validate") {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString(); });
      req.on("end", () => {
        if (body.includes("UNRESOLVABLE") || body.includes("UNKNOWN")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          const unknown = body.includes("UNKNOWN");
          res.end(JSON.stringify({ valid: unknown ? null : false, errors: [unknown ? "Cannot read wrapped spec: EACCES" : 'No agent.yaml found at /missing/agent.yaml'], resolution: unknown ? "unknown" : "not_resolvable", sourcePath: url.searchParams.get("sourcePath") }));
        } else if (body.includes("ADVISED")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          const invalid = body.includes("ADVISED-INVALID");
          res.end(JSON.stringify({ valid: !invalid, errors: invalid ? ["name is required"] : [], advisories: ['defaults.effort: non-string value "3" ignored; effort must be a text value'] }));
        } else if (body.includes("INVALID")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ valid: false, errors: ["name is required", "missing runtime"] }));
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ valid: true, errors: [] }));
        }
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

describe("rig agent", () => {
  let srv: ReturnType<typeof createMockDaemon>;
  let port: number;

  beforeAll(async () => {
    srv = createMockDaemon();
    port = await srv.listen();
  });
  afterAll(async () => { await srv.close(); });

  function agentDeps(fileContent: string): AgentDeps {
    return {
      lifecycleDeps: runningLifecycleDeps(port),
      clientFactory: (baseUrl) => new DaemonClient(baseUrl),
      readFile: vi.fn(() => fileContent),
    };
  }


  it.each([
    ["remote HTTP", "http://remote.example:7433"],
    ["remote HTTPS", "https://remote.example"],
    ["loopback override, possibly a tunnel", "http://127.0.0.1:8743"],
    ["discovered endpoint without a local record", ""],
  ])("does not resolve this CLI's path on a %s", async (_case, url) => {
    vi.stubEnv("OPENRIG_URL", url);
    const requested: string[] = [];
    const deps: AgentDeps = {
      lifecycleDeps: mockLifecycleDeps(),
      clientFactory: () => ({
        postText: async (route: string, body: string) => {
          requested.push(route);
          const response = await agentsRoutes.request(route.replace("/api/agents", ""), { method: "POST", body });
          return { status: response.status, data: await response.json() };
        },
      }) as DaemonClient,
      readFile: () => 'name: custom\nversion: "1.0"\nwraps: { ref: "local:../stock" }\nprofiles: { default: {} }\n',
    };
    try {
      for (const json of [false, true]) {
        const program = new Command().addCommand(agentCommand(deps));
        const { logs, exitCode } = await captureLogs(() => program.parseAsync(["agent", "validate", "caller-only/agent.yaml", ...(json ? ["--json"] : [])], { from: "user" }));
        expect(exitCode).toBeUndefined();
        const output = logs.join("\n");
        if (json) expect(JSON.parse(output)).toMatchObject({ valid: null, resolution: "unknown" });
        else expect(output).toContain("Agent spec resolution unknown:");
        expect(output).toContain("not known to share this CLI's filesystem");
        expect(output).toContain("unset OPENRIG_URL");
        expect(requested.at(-1)).toBe("/api/agents/validate");
      }
      // A remote daemon can still validate structure, including a known structural failure.
      deps.readFile = () => 'name: plain\nversion: "1.0"\nprofiles: {}\n';
      const valid = await captureLogs(() => new Command().addCommand(agentCommand(deps)).parseAsync(["agent", "validate", "agent.yaml", "--json"], { from: "user" }));
      expect(JSON.parse(valid.logs.join("\n"))).toMatchObject({ valid: true });
      expect(valid.exitCode).toBeUndefined();
      deps.readFile = () => 'name: custom\nversion: "1.0"\nwraps: { ref: 123 }\nprofiles: {}\n';
      const invalid = await captureLogs(() => new Command().addCommand(agentCommand(deps)).parseAsync(["agent", "validate", "agent.yaml", "--json"], { from: "user" }));
      expect(JSON.parse(invalid.logs.join("\n"))).toMatchObject({ valid: false });
      expect(invalid.exitCode).toBe(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    ["recorded IPv4 loopback", "http://127.0.0.1:8743", 8743, 123, true],
    ["recorded localhost", "http://localhost:8743", 8743, 123, true],
    ["recorded IPv6 loopback", "http://[::1]:8743", 8743, 123, true],
    ["another PID", "http://127.0.0.1:8743", 8743, 999, false],
    ["another port", "http://127.0.0.1:8743", 8744, 123, false],
    ["no health PID", "http://127.0.0.1:8743", 8743, undefined, false],
    ["remote with matching numbers", "http://remote.example:8743", 8743, 123, false],
    ["no startup record", "http://127.0.0.1:8743", undefined, 123, false],
  ] as const)("checks wrapper resolution only for the same local daemon: %s", async (_case, url, recordedPort, healthPid, local) => {
    vi.stubEnv("OPENRIG_URL", url);
    const requested: string[] = [];
    const deps: AgentDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: (p) => p === STATE_FILE && recordedPort !== undefined,
        readFile: (p) => p === STATE_FILE && recordedPort !== undefined ? JSON.stringify(runningState(recordedPort)) : null,
        fetch: async () => ({ ok: true, json: async () => healthPid === undefined ? {} : { pid: healthPid } }),
      }),
      clientFactory: () => ({
        postText: async (route: string, body: string) => {
          requested.push(route);
          const response = await agentsRoutes.request(route.replace("/api/agents", ""), { method: "POST", body });
          return { status: response.status, data: await response.json() };
        },
      }) as DaemonClient,
      readFile: () => 'name: custom\nversion: "1.0"\nwraps: { ref: "local:../missing-base-4855" }\nprofiles: { default: {} }\n',
    };
    try {
      for (const json of [false, true]) {
        const { logs, exitCode } = await captureLogs(() => new Command().addCommand(agentCommand(deps)).parseAsync(
          ["agent", "validate", "caller-only-4855/agent.yaml", ...(json ? ["--json"] : [])], { from: "user" },
        ));
        const output = logs.join("\n");
        expect(exitCode).toBe(local ? 1 : undefined);
        if (json) expect(JSON.parse(output)).toMatchObject(local
          ? { valid: false, resolution: "not_resolvable" } : { valid: null, resolution: "unknown" });
        else expect(output).toContain(local ? "Agent spec not resolvable:" : "Agent spec resolution unknown:");
        expect(requested.at(-1)).toBe("/api/agents/validate" + (local
          ? "?sourcePath=" + encodeURIComponent(path.resolve("caller-only-4855/agent.yaml")) : ""));
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("names the daemon-host limit and all exit outcomes in validate help", () => {
    const help = agentCommand().commands.find(c => c.name() === "validate")!.helpInformation().replace(/\s+/g, " ");
    expect(help).toContain("daemon's host");
    expect(help).toContain("Exit 0 for valid or unknown; 1 for a known failure");
  });

  // T1: rig agent validate valid spec -> exit 0, output contains "valid"
  it("agent validate valid spec: prints valid + name + version", async () => {
    const deps = agentDeps("name: my-agent\nversion: 1.2.0\nruntime: claude-code\n");
    const program = new Command();
    program.addCommand(agentCommand(deps));
    const { logs, exitCode } = await captureLogs(() => program.parseAsync(["node", "rig", "agent", "validate", "agent.yaml"]));
    const output = logs.join("\n");
    expect(output).toContain("Agent spec valid");
    expect(output).toContain("my-agent");
    expect(output).toContain("v1.2.0");
    expect(exitCode).toBeUndefined();
  });

  it("agent validate prints each advisory, valid or not, and an advisory never fails it", async () => {
    for (const [content, exit] of [["name: my-agent\nversion: 1.2.0\n# ADVISED\n", undefined], ["# ADVISED-INVALID\n", 1]] as const) {
      const program = new Command();
      program.addCommand(agentCommand(agentDeps(content)));
      const { logs, exitCode } = await captureLogs(() => program.parseAsync(["node", "rig", "agent", "validate", "agent.yaml"]));
      expect(logs).toContain('⚠ agent spec advisory: defaults.effort: non-string value "3" ignored; effort must be a text value');
      expect(exitCode).toBe(exit);
    }
  });

  // T2: rig agent validate invalid spec -> exit 1, output contains error
  it("agent validate invalid spec: prints errors, exitCode 1", async () => {
    const deps = agentDeps("INVALID");
    const program = new Command();
    program.addCommand(agentCommand(deps));
    const { logs, exitCode } = await captureLogs(() => program.parseAsync(["node", "rig", "agent", "validate", "agent.yaml"]));
    const output = logs.join("\n");
    expect(output).toContain("name is required");
    expect(output).toContain("missing runtime");
    expect(exitCode).toBe(1);
  });
  it.each([
    ["UNRESOLVABLE", "not resolvable", 1],
    ["UNKNOWN", "resolution unknown", undefined],
  ] as const)("prints %s distinctly and passes the absolute source location", async (content, label, exit) => {
    for (const json of [false, true]) {
      const program = new Command();
      program.addCommand(agentCommand(agentDeps(content)));
      const { logs, exitCode } = await captureLogs(() => program.parseAsync([
        "node", "rig", "agent", "validate", "specs/agent.yaml", ...(json ? ["--json"] : []),
      ]));
      expect(exitCode).toBe(exit);
      if (json) {
        const data = JSON.parse(logs.join("\n"));
        expect(data.sourcePath).toBe(path.resolve("specs/agent.yaml"));
        expect(data.valid).toBe(content === "UNKNOWN" ? null : false);
      } else {
        expect(logs.join("\n")).toContain("Agent spec " + label + ":\n  ");
        expect(logs.join("\n")).not.toContain("Agent spec valid:");
        expect(logs.join("\n")).not.toContain("Agent spec invalid:");
      }
    }
  });

});
