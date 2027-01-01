import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Command } from "commander";
import { whoamiCommand, resolveIdentitySource } from "../src/commands/whoami.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function mockLifecycleDeps(): LifecycleDeps {
  return { spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never), fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(() => true), readFile: vi.fn(() => null), writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => false), mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true) };
}

function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const logs: string[] = []; const origLog = console.log; const origErr = console.error; const origExitCode = process.exitCode; process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" ")); console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try { await fn(); } finally { console.log = origLog; console.error = origErr; } const exitCode = process.exitCode; process.exitCode = origExitCode; resolve({ logs, exitCode });
  });
}

function runningDeps(port: number): StatusDeps {
  return { lifecycleDeps: { ...mockLifecycleDeps(), exists: vi.fn((p: string) => p === STATE_FILE), readFile: vi.fn((p: string) => { if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-04-03T00:00:00Z" } as DaemonState); return null; }), fetch: vi.fn(async () => ({ ok: true })) }, clientFactory: (baseUrl) => new DaemonClient(baseUrl) };
}

function stoppedDeps(): StatusDeps {
  return {
    lifecycleDeps: {
      ...mockLifecycleDeps(),
      exists: vi.fn(() => false),
      fetch: vi.fn(async () => { throw new Error("refused"); }),
    },
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

const WHOAMI_RESPONSE = {
  resolvedBy: "node_id",
  identity: {
    rigId: "rig-1", rigName: "my-rig", nodeId: "node-1", logicalId: "dev.impl",
    attachmentType: "tmux",
    podId: "pod-dev-123", podNamespace: "dev", podLabel: "Development", memberId: "impl", memberLabel: "Implementer",
    sessionName: "dev-impl@my-rig", runtime: "claude-code", cwd: "/tmp",
    agentRef: "local:agents/impl", profile: "default",
    resolvedSpecName: "impl", resolvedSpecVersion: "1.0",
  },
  peers: [{ logicalId: "dev.qa", sessionName: "dev-qa@my-rig", runtime: "codex", podId: "pod-dev-123", podNamespace: "dev", memberId: "qa" }],
  peersNote: "peers = this rig's roster excluding self (no edge filter); edges = directional relationships; use `rig ps --nodes` for node inventory including self + live state",
  edges: {
    outgoing: [{ kind: "delegates_to", to: { logicalId: "dev.qa", sessionName: "dev-qa@my-rig" } }],
    incoming: [],
  },
  transcript: { enabled: true, path: "/tmp/transcripts/my-rig/dev-impl@my-rig.log", tailCommand: "rig transcript dev-impl@my-rig --tail 100", grepCommand: null },
  commands: { sendExamples: ["rig send dev-qa@my-rig 'message' --verify"], captureExamples: ["rig capture dev-qa@my-rig"] },
};

const UNBOUND_WHOAMI_RESPONSE = {
  ...WHOAMI_RESPONSE,
  identity: {
    ...WHOAMI_RESPONSE.identity,
    sessionName: null,
  },
  transcript: { enabled: false, path: null, tailCommand: null, grepCommand: null },
  commands: { sendExamples: [], captureExamples: [] },
};

describe("Whoami CLI", () => {
  let server: http.Server;
  let port: number;
  let savedEnv: Record<string, string | undefined>;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? "");
      if (url.includes("/api/whoami") && url.includes("nodeId=node-1")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(WHOAMI_RESPONSE));
      } else if (url.includes("/api/whoami") && url.includes("nodeId=node-2")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(UNBOUND_WHOAMI_RESPONSE));
      } else if (url.includes("/api/whoami") && url.includes("sessionName=dev-impl")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ...WHOAMI_RESPONSE, resolvedBy: "session_name" }));
      } else if (url.includes("/api/whoami") && url.includes("sessionName=unknown")) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Session not found in any managed rig. Check: rig ps --nodes" }));
      } else if (url.includes("/api/whoami") && url.includes("sessionName=ambiguous")) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Session 'ambiguous' is ambiguous — found in 2 rigs." }));
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => { server.close(); });

  beforeEach(() => {
    savedEnv = {
      OPENRIG_NODE_ID: process.env["OPENRIG_NODE_ID"],
      OPENRIG_SESSION_NAME: process.env["OPENRIG_SESSION_NAME"],
      TMUX_PANE: process.env["TMUX_PANE"],
    };
    delete process.env["OPENRIG_NODE_ID"];
    delete process.env["OPENRIG_SESSION_NAME"];
    delete process.env["TMUX_PANE"];
  });

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(whoamiCommand(runningDeps(port)));
    return prog;
  }

  it("--node-id flag resolves and prints identity", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("my-rig");
    expect(output).toContain("dev-impl@my-rig");
  });

  it("--session flag resolves and prints identity", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--session", "dev-impl@my-rig"]);
    });
    expect(logs.join("\n")).toContain("my-rig");
  });

  it("OPENRIG_NODE_ID env var resolves when no flags given", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami"]);
    });
    expect(logs.join("\n")).toContain("my-rig");
  });

  it("OPENRIG_SESSION_NAME env var resolves when no node-id env", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@my-rig";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami"]);
    });
    expect(logs.join("\n")).toContain("my-rig");
  });

  it.each(["linux", "win32"] as const)("uses the caller's tmux session without metadata on %s", (platform) => {
    // Test the resolution function directly with a controlled tmux mock
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
    vi.stubEnv("TMUX", "/caller-socket,1,0");
    process.env["TMUX_PANE"] = "%42";
    const mockTmuxExec = vi.fn((cmd: string) => {
      if (cmd.includes("show-option")) throw new Error("unknown option");
      return "dev-impl@my-rig";
    });

    const result = (() => {
      try {
        return resolveIdentitySource({}, mockTmuxExec);
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }
    })();

    const displayCalls = mockTmuxExec.mock.calls.filter((c) => (c[0] as string).includes("display-message"));
    expect(displayCalls).toHaveLength(1);
    expect(displayCalls[0]![0]).toBe(platform === "win32"
      ? 'tmux display-message -p "#{session_name}"'
      : "tmux display-message -p -t '%42' \"#{session_name}\"");
    expect(result).toEqual({ sessionName: "dev-impl@my-rig" });
  });

  // A pane id reaches tmux through a shell, as one word that shell doesn't expand: single-quoted for a POSIX shell, and
  // double-quoted on Windows, whose cmd.exe doesn't quote with single quotes (and doesn't run $(...)).
  it.each(["linux", "win32"] as const)("quotes the pane id as one shell word in every tmux read on %s", (platform) => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
    vi.stubEnv("TMUX", "");
    vi.stubEnv("OPENRIG_NODE_ID", "");
    vi.stubEnv("OPENRIG_SESSION_NAME", "");
    process.env["TMUX_PANE"] = "%1$(echo hi)";
    const commands: string[] = [];
    const mockTmuxExec = vi.fn((cmd: string) => {
      commands.push(cmd);
      if (cmd.includes("#{pane_pid}")) return String(process.ppid);
      throw new Error("unknown option");
    });
    try {
      resolveIdentitySource({}, mockTmuxExec, () => new Set([process.pid, process.ppid]));
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
    const tmuxReads = commands.filter((cmd) => cmd.includes(" -t "));
    expect(tmuxReads).toHaveLength(4);
    for (const cmd of tmuxReads) {
      expect(cmd).toContain(platform === "win32" ? ' -t "%1$(echo hi)" ' : " -t '%1$(echo hi)' ");
    }
  });

  it("--json prints raw daemon JSON response", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.resolvedBy).toBe("node_id");
    expect(parsed.identity.logicalId).toBe("dev.impl");
    expect(parsed.peers).toBeDefined();
    expect(parsed.edges).toBeDefined();
  });

  it("no resolution source → exit 1 with guidance", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("Cannot determine identity");
  });

  it("daemon 404 → exit 1 with not-found guidance", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--session", "unknown"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("not found");
  });

  it("daemon 409 → exit 1 with ambiguity message", async () => {
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--session", "ambiguous"]);
    });
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("ambiguous");
  });

  // Adopted-session parity: tmux metadata resolution
  it("TMUX_PANE with @rigged_node_id metadata resolves nodeId (takes precedence over display-message)", () => {
    process.env["TMUX_PANE"] = "%42";
    vi.stubEnv("TMUX", "/caller-socket,1,0"); // a normal pane: TMUX names the caller's own server
    // Mock: @rigged_node_id returns a value, display-message would return a DIFFERENT session name
    const mockTmuxExec = vi.fn((cmd: string) => {
      if (cmd.includes("show-option") && cmd.includes("@rigged_node_id")) return "node-claimed-123";
      if (cmd.includes("display-message")) return "fallback-session-name";
      throw new Error("unexpected tmux call");
    });

    const result = resolveIdentitySource({}, mockTmuxExec);

    expect(result).toEqual({ nodeId: "node-claimed-123" });
    // display-message should NOT have been called — metadata took precedence
    const displayCalls = mockTmuxExec.mock.calls.filter((c) => (c[0] as string).includes("display-message"));
    expect(displayCalls).toHaveLength(0);
  });

  it("TMUX_PANE with @rigged_session_name (no node_id) resolves sessionName (takes precedence over display-message)", () => {
    process.env["TMUX_PANE"] = "%42";
    vi.stubEnv("TMUX", "/caller-socket,1,0"); // a normal pane: TMUX names the caller's own server
    const mockTmuxExec = vi.fn((cmd: string) => {
      if (cmd.includes("show-option") && cmd.includes("@rigged_node_id")) throw new Error("unknown option");
      if (cmd.includes("show-option") && cmd.includes("@rigged_session_name")) return "claimed-session@rig";
      if (cmd.includes("display-message")) return "different-raw-session";
      throw new Error("unexpected tmux call");
    });

    const result = resolveIdentitySource({}, mockTmuxExec);

    expect(result).toEqual({ sessionName: "claimed-session@rig" });
    const displayCalls = mockTmuxExec.mock.calls.filter((c) => (c[0] as string).includes("display-message"));
    expect(displayCalls).toHaveLength(0);
  });

  it("TMUX_PANE with no metadata falls back to display-message", () => {
    process.env["TMUX_PANE"] = "%42";
    vi.stubEnv("TMUX", "/caller-socket,1,0"); // a normal pane: TMUX names the caller's own server
    const mockTmuxExec = vi.fn((cmd: string) => {
      if (cmd.includes("show-option")) throw new Error("unknown option");
      if (cmd.includes("display-message")) return "raw-session-name";
      throw new Error("unexpected tmux call");
    });

    const result = resolveIdentitySource({}, mockTmuxExec);

    expect(result).toEqual({ sessionName: "raw-session-name" });
  });

  it("TMUX_PANE with metadata error falls through gracefully to display-message", () => {
    process.env["TMUX_PANE"] = "%42";
    vi.stubEnv("TMUX", "/caller-socket,1,0"); // a normal pane: TMUX names the caller's own server
    let callCount = 0;
    const mockTmuxExec = vi.fn((cmd: string) => {
      callCount++;
      if (cmd.includes("show-option")) throw new Error("tmux not available");
      if (cmd.includes("display-message")) return "fallback-session";
      throw new Error("unexpected");
    });

    const result = resolveIdentitySource({}, mockTmuxExec);

    expect(result).toEqual({ sessionName: "fallback-session" });
  });

  describe("TMUX_PANE without TMUX: the pane id may be another tmux server's", () => {
    afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
    // The default server, which a tmux client asks without TMUX, has its own pane %0: another team's managed seat.
    const anotherServersPane = (cmd: string) => {
      if (cmd.includes("@rigged_node_id")) return "node-of-another-seat";
      if (cmd.includes("@rigged_session_name")) return "advisor-lead@kernel";
      if (cmd.includes("#{pane_pid}")) return "5000";
      if (cmd.includes("#{session_name}")) return "advisor-lead@kernel";
      throw new Error(`unexpected tmux call: ${cmd}`);
    };
    const identityReads = (exec: ReturnType<typeof vi.fn>) => exec.mock.calls.map((c) => String(c[0]))
      .filter((cmd) => cmd.includes("@rigged") || cmd.includes("#{session_name}"));

    it.each([
      ["A: inside another server's pane, started with TMUX removed", "%0"],
      ["B: no tmux client at all, only a TMUX_PANE value", "%0"],
    ])("%s: that pane isn't this command's, so no one is named", (_label, pane) => {
      vi.stubEnv("TMUX", "");
      process.env["TMUX_PANE"] = pane;
      const exec = vi.fn(anotherServersPane);
      // This command's own process chain doesn't include pane %0's process (5000).
      expect(resolveIdentitySource({}, exec, () => new Set([process.pid, 4000, 1]))).toBeNull();
      expect(identityReads(exec)).toEqual([]);
    });

    it("a pane whose process is this command's own ancestor is the caller's, even with TMUX removed", () => {
      vi.stubEnv("TMUX", "");
      process.env["TMUX_PANE"] = "%0";
      expect(resolveIdentitySource({}, vi.fn(anotherServersPane), () => new Set([process.pid, 5000, 1]))).toEqual({ nodeId: "node-of-another-seat" });
    });

    it("a process chain that can't be read names no one", () => {
      vi.stubEnv("TMUX", "");
      process.env["TMUX_PANE"] = "%0";
      const exec = vi.fn(anotherServersPane);
      expect(resolveIdentitySource({}, exec, () => null)).toBeNull();
      expect(identityReads(exec)).toEqual([]);
    });

    it("C: with TMUX set, tmux asks the caller's own server, as before, with no process check", () => {
      vi.stubEnv("TMUX", "/tmp/tmux-1000/q1,77,0");
      process.env["TMUX_PANE"] = "%0";
      const ancestors = vi.fn(() => new Set<number>());
      const exec = vi.fn((cmd: string) => { if (cmd.includes("show-option")) throw new Error("unknown option"); return "q1"; });
      expect(resolveIdentitySource({}, exec, ancestors)).toEqual({ sessionName: "q1" });
      expect(ancestors).not.toHaveBeenCalled();
    });

    it("on Windows without TMUX the same rule holds: an unproven pane names no one", () => {
      vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
      vi.stubEnv("TMUX", "");
      process.env["TMUX_PANE"] = "%0";
      expect(resolveIdentitySource({}, vi.fn(anotherServersPane), () => null)).toBeNull();
    });

    it("a TMUX value with no socket (it starts with a comma) counts as unset, as tmux reads it", () => {
      vi.stubEnv("TMUX", ",77,0");
      process.env["TMUX_PANE"] = "%0";
      expect(resolveIdentitySource({}, vi.fn(anotherServersPane), () => new Set([process.pid, 4000, 1]))).toBeNull();
    });

    it("explicit and environment identities are untouched", () => {
      vi.stubEnv("TMUX", "");
      process.env["TMUX_PANE"] = "%0";
      const exec = vi.fn(anotherServersPane);
      expect(resolveIdentitySource({ session: "me@rig" }, exec, () => null)).toEqual({ sessionName: "me@rig" });
      expect(resolveIdentitySource({ nodeId: "node-me" }, exec, () => null)).toEqual({ nodeId: "node-me" });
      process.env["OPENRIG_SESSION_NAME"] = "env-me@rig";
      expect(resolveIdentitySource({}, exec, () => null)).toEqual({ sessionName: "env-me@rig" });
      expect(exec).not.toHaveBeenCalled();
    });

    it.each([{ args: [] }, { args: ["--json"] }])("whoami says why it can't name the caller, and how to say who it is ($args)", async ({ args }) => {
      const tmuxDir = mkdtempSync(join(tmpdir(), "whoami-tmux-"));
      vi.stubEnv("TMUX", "");
      vi.stubEnv("TMUX_TMPDIR", tmuxDir); // an empty socket folder: no default server answers
      process.env["TMUX_PANE"] = "%999999";
      const errors: string[] = [];
      const out: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { errors.push(a.join(" ")); });
      vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
      let code: typeof process.exitCode;
      try {
        await makeCmd().parseAsync(["node", "rig", "whoami", ...args]);
        code = process.exitCode;
      } finally { process.exitCode = undefined; rmSync(tmuxDir, { recursive: true, force: true }); }
      const why = "Cannot determine identity: TMUX_PANE is set without TMUX, so OpenRig can't tell which tmux server that pane is on, and couldn't confirm it's this command's own pane. Use --session or --node-id, or set OPENRIG_SESSION_NAME.";
      expect(code).toBe(1);
      if (args.includes("--json")) {
        // Under --json the same words come as the command's one JSON error on stdout, with nothing on stderr.
        expect(errors).toEqual([]);
        expect(JSON.parse(out.join("\n"))).toEqual({ ok: false, error: { code: "identity_unknown", message: why } });
      } else {
        expect(errors.join("\n")).toContain(why);
      }
    });
  });

  it("prints nothing on the terminal when tmux has no identity for the pane", () => {
    // Real tmux (or none) against an empty socket dir: every lookup fails, and none of it reaches the person.
    const tmuxDir = mkdtempSync(join(tmpdir(), "whoami-tmux-"));
    const env: NodeJS.ProcessEnv = { ...process.env, TMUX_PANE: "%999999", TMUX_TMPDIR: tmuxDir, NODE_NO_WARNINGS: "1" };
    for (const key of ["TMUX", "OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "RIGGED_NODE_ID", "RIGGED_SESSION_NAME"]) delete env[key];
    const whoami = new URL("../src/commands/whoami.ts", import.meta.url).href;
    try {
      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
        `const { resolveIdentitySource } = await import(${JSON.stringify(whoami)}); console.log(JSON.stringify(resolveIdentitySource({})));`],
        { env, encoding: "utf-8", timeout: 30_000 });
      expect(child.stdout.trim()).toBe("null");
      expect(child.stderr).toBe("");
    } finally { rmSync(tmuxDir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === "win32")("an unresponsive default tmux lookup returns unknown instead of hanging", () => {
    const bin = mkdtempSync(join(tmpdir(), "whoami-unresponsive-"));
    writeFileSync(join(bin, "tmux"), "#!/bin/sh\nexec /bin/sleep 6\n", { mode: 0o700 });
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: bin + delimiter + process.env.PATH, TMUX: "", TMUX_PANE: "%999999", NODE_NO_WARNINGS: "1" };
    for (const key of ["OPENRIG_NODE_ID", "OPENRIG_SESSION_NAME", "RIGGED_NODE_ID", "RIGGED_SESSION_NAME"]) delete env[key];
    const source = new URL("../src/commands/whoami.ts", import.meta.url).href;
    try {
      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
        `const { resolveIdentitySource } = await import(${JSON.stringify(source)}); console.log(JSON.stringify(resolveIdentitySource({})));`],
        { env, encoding: "utf-8", timeout: 4_000 });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      expect(child.stdout.trim()).toBe("null");
      expect(child.stderr).toBe("");
    } finally { rmSync(bin, { recursive: true, force: true }); }
  });

  it("human output includes rig, pod, session, peers, edges, transcript", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Rig:");
    expect(output).toContain("my-rig");
    expect(output).toContain("Pod:        dev / impl");
    expect(output).toContain("Logical ID:");
    expect(output).toContain("Transport:");
    expect(output).toContain("dev.impl");
    expect(output).toContain("Pod:");
    expect(output).toContain("Session:");
    expect(output).toContain("dev-impl@my-rig");
    expect(output).toContain("Peers:");
    expect(output).toContain("dev.qa");
    expect(output).toContain("Edges:");
    expect(output).toContain("delegates_to");
    expect(output).toContain("Transcript:");
  });

  // OPR.99.0.6.1 — the clarified Peers header (the roster contract, in-band).
  it("human Peers header names the roster contract and points at edges + rig ps --nodes", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami"]);
    });
    const output = logs.join("\n");
    // Legacy grep target preserved verbatim.
    expect(output).toContain("Peers:");
    // The discriminator: a fresh reader cannot misread peers[] as the
    // edge-subset (pointed to edges below) or as host inventory (pointed to
    // rig ps --nodes for inventory incl. self).
    expect(output).toContain("roster, excluding self");
    expect(output).toContain("directional edges below");
    expect(output).toContain("rig ps --nodes");
    // Peers + edges still render normally under the clarified header.
    expect(output).toContain("dev.qa");
    expect(output).toContain("delegates_to");
  });

  it("--full --json carries the additive peersNote; peers[] name/shape unchanged; no roster field", async () => {
    // OPR.0.4.0.27: the FULL peer shape now lives behind --full (bare --json is
    // the compact recovery projection).
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--full", "--json"]);
    });
    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.peersNote).toContain("roster excluding self");
    expect(Array.isArray(parsed.peers)).toBe(true);
    expect(Object.keys(parsed.peers[0]).sort()).toEqual(
      ["logicalId", "memberId", "podId", "podNamespace", "runtime", "sessionName"],
    );
    expect(parsed.roster).toBeUndefined();
    expect(parsed.podRoster).toBeUndefined();
  });

  it("human output shows missing session honestly and omits transcript section for unbound nodes", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-2"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Session:    —");
    expect(output).not.toContain("Transcript:");
  });

  it("daemon down with OPENRIG_NODE_ID env returns partial JSON instead of hard-failing", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    const program = new Command();
    program.exitOverride();
    program.addCommand(whoamiCommand(stoppedDeps()));

    const { logs, exitCode } = await captureLogs(async () => {
      await program.parseAsync(["node", "rig", "whoami", "--json"]);
    });

    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.partial).toBe(true);
    expect(parsed.daemonReachable).toBe(false);
    expect(parsed.identity.nodeId).toBe("node-1");
    expect(exitCode).toBeUndefined();
  });

  it("daemon down preserves OPENRIG_SESSION_NAME alongside OPENRIG_NODE_ID in partial JSON", async () => {
    process.env["OPENRIG_NODE_ID"] = "node-1";
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@my-rig";
    const program = new Command();
    program.exitOverride();
    program.addCommand(whoamiCommand(stoppedDeps()));

    const { logs, exitCode } = await captureLogs(async () => {
      await program.parseAsync(["node", "rig", "whoami", "--json"]);
    });

    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.partial).toBe(true);
    expect(parsed.identity.nodeId).toBe("node-1");
    expect(parsed.identity.sessionName).toBe("dev-impl@my-rig");
    expect(exitCode).toBeUndefined();
  });

  it("daemon down with OPENRIG_SESSION_NAME env prints partial human output", async () => {
    process.env["OPENRIG_SESSION_NAME"] = "dev-impl@my-rig";
    const program = new Command();
    program.exitOverride();
    program.addCommand(whoamiCommand(stoppedDeps()));

    const { logs, exitCode } = await captureLogs(async () => {
      await program.parseAsync(["node", "rig", "whoami"]);
    });

    const output = logs.join("\n");
    expect(output).toContain("daemon unreachable — topology and peer info unavailable.");
    expect(output).toContain("dev-impl@my-rig");
    expect(exitCode).toBeUndefined();
  });

  // --- OPR.0.4.0.27 compact-default whoami ---

  it("AC-1/AC-3: --json default is the compact recovery allowlist (exact keys), omitting heavy fields", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1", "--json"]);
    });
    const json = JSON.parse(logs.join("")) as Record<string, any>;
    // identity = EXACTLY the 8 recovery keys.
    expect(Object.keys(json.identity).sort()).toEqual(
      ["logicalId", "memberId", "nodeId", "podId", "podNamespace", "rigName", "runtime", "sessionName"],
    );
    // recovery essentials present.
    expect(json.resolvedBy).toBe("node_id");
    expect(json.identity.rigName).toBe("my-rig");
    expect(json.identity.nodeId).toBe("node-1");
    expect(json.identity.sessionName).toBe("dev-impl@my-rig");
    expect(json.peers[0].sessionName).toBe("dev-qa@my-rig");
    expect(json.peersNote).toBeTruthy();
    expect(json.edges.outgoing[0].to.sessionName).toBe("dev-qa@my-rig");
    expect(json.transcript.path).toContain("dev-impl@my-rig");
    // heavy/verbose fields OMITTED.
    expect(json.contextUsage).toBeUndefined();
    expect(json.commands).toBeUndefined();
    expect(json.workspace).toBeUndefined();
    expect(json.runtimeContext).toBeUndefined();
    expect(json.identity.cwd).toBeUndefined();
    expect(json.identity.agentRef).toBeUndefined();
    expect(json.identity.rigId).toBeUndefined();
    // peers dropped their verbose sub-fields.
    expect(json.peers[0].podId).toBeUndefined();
    expect(json.peers[0].memberId).toBeUndefined();
  });

  it("AC-2: --full --json reproduces the complete payload", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1", "--json", "--full"]);
    });
    const json = JSON.parse(logs.join("")) as Record<string, any>;
    expect(json.commands).toBeDefined();
    expect(json.identity.cwd).toBe("/tmp");
    expect(json.identity.agentRef).toBe("local:agents/impl");
    expect(json.identity.rigId).toBe("rig-1");
    expect(json.peers[0].podId).toBe("pod-dev-123");
  });

  it("compact human output omits the Context line; --full keeps it", async () => {
    const compact = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1"]);
    });
    expect(compact.logs.join("\n")).not.toContain("Context:");
    expect(compact.logs.join("\n")).toContain("my-rig"); // identity still rendered

    const full = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1", "--full"]);
    });
    expect(full.logs.join("\n")).toContain("Context:");
  });

  it("--full names Claude's compaction figure beside full-window usage", async () => {
    const response = WHOAMI_RESPONSE as Record<string, unknown>;
    const original = response.contextUsage;
    response.contextUsage = { availability: "known", usedPercentage: 18, remainingPercentage: 82, contextWindowSize: 1000000, compactionUsedPercentage: 69 };
    try {
      const full = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1", "--full"]);
      });
      expect(full.logs.join("\n")).toContain("18% used (82% remaining, 1000000 window); 69% compaction (Claude)");
    } finally {
      response.contextUsage = original;
    }
  });

  it("--full says the full window is unknown when only Claude's compaction figure is known", async () => {
    const response = WHOAMI_RESPONSE as Record<string, unknown>;
    const original = response.contextUsage;
    response.contextUsage = { availability: "known", usedPercentage: null, remainingPercentage: null, contextWindowSize: null, compactionUsedPercentage: 69 };
    try {
      const full = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "whoami", "--node-id", "node-1", "--full"]);
      });
      expect(full.logs.join("\n")).toContain("full window unknown; 69% compaction (Claude)");
      expect(full.logs.join("\n")).not.toContain("null");
    } finally {
      response.contextUsage = original;
    }
  });

  it("AC-6: --help teaches --full / --verbose", () => {
    let out = "";
    const cmd = whoamiCommand(runningDeps(port));
    cmd.configureOutput({ writeOut: (s) => { out += s; } });
    cmd.outputHelp();
    const help = out.replace(/\s+/g, " ");
    expect(help).toContain("--full");
    expect(help).toContain("--verbose");
  });
});
