import { createServer } from "node:http";
import nodePath from "node:path";
import { describe, it, expect, vi } from "vitest";
import { createProgram } from "../src/index.js";
import { Command } from "commander";
import {
  CLASSIC_UI_LOCAL_ONLY,
  classicUiUrl,
  UI_DISABLED_GUIDANCE,
  UI_MAINTENANCE_NOTICE,
  uiCommand,
  type UiDeps,
} from "../src/commands/ui.js";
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

async function captureLogs(fn: () => Promise<unknown>): Promise<string[]> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => logs.push(args.join(" "));
  try {
    await fn();
    return logs;
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function runningState(port: number): DaemonState {
  return { pid: 123, port, db: "test.sqlite", startedAt: "2026-03-24T00:00:00Z" };
}

function runningDeps(port: number, execFn?: UiDeps["exec"]): UiDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(runningState(port));
        return null;
      }),
      fetch: vi.fn(async () => ({ ok: true })),
    }),
    exec: execFn ?? vi.fn(async () => {}),
    // macOS's opener unless a test says otherwise, so these read the same on any machine that runs them.
    platform: "darwin",
    // No Studio unless a test says so; no test reads a real /healthz.
    readStudio: vi.fn(async () => null),
    // The daemon serves the UI unless a test says otherwise; no test reaches a real port.
    probeUi: vi.fn(async () => ({ status: 200, headers: new Headers({ "content-type": "text/html" }) })),
  };
}

describe("rig ui open", () => {
  it("prints the maintenance notice to stderr on every invocation", async () => {
    expect(UI_MAINTENANCE_NOTICE).toBe(
      "The OpenRig UI is experimental and in maintenance mode. It is not under active development; support is best-effort. The CLI is the primary supported interface. Contributions welcome.",
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const execFn = vi.fn(async () => {});
    const deps = runningDeps(8888, execFn);

    for (let invocation = 0; invocation < 2; invocation += 1) {
      const program = new Command();
      program.addCommand(uiCommand(deps));
      await program.parseAsync(["node", "rig", "ui", "open"]);
    }

    expect(error.mock.calls.filter(([line]) => line === UI_MAINTENANCE_NOTICE)).toHaveLength(2);
    error.mockRestore();
  });

  // Test 1: Daemon up -> exec open with UI URL AND prints URL
  it("daemon up -> exec open with UI URL and prints URL", async () => {
    const execFn = vi.fn(async () => {});
    const deps = runningDeps(8888, execFn);
    const program = new Command();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]));

    expect(execFn).toHaveBeenCalledWith("open", ["http://127.0.0.1:8888"]);
    expect(logs.join("\n")).toContain("http://127.0.0.1:8888");
  });

  // Test 2: Daemon down -> error, no exec
  it("daemon down -> error, no exec", async () => {
    const execFn = vi.fn(async () => {});
    const deps: UiDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn(() => false),
        fetch: vi.fn(async () => { throw new Error("refused"); }),
      }),
      exec: execFn,
    };
    const program = new Command();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]));

    expect(logs.join("\n")).toMatch(/not running/i);
    expect(execFn).not.toHaveBeenCalled();
  });

  it("no daemon.json but configured daemon is healthy -> opens recovered daemon URL", async () => {
    const savedPort = process.env["OPENRIG_PORT"];
    const savedHost = process.env["OPENRIG_HOST"];
    process.env["OPENRIG_PORT"] = "7555";
    process.env["OPENRIG_HOST"] = "127.0.0.1";
    try {
      const execFn = vi.fn(async () => {});
      const deps: UiDeps = {
        lifecycleDeps: mockLifecycleDeps({
          exists: vi.fn(() => false),
          fetch: vi.fn(async (url: string) => {
            expect(url).toBe("http://127.0.0.1:7555/healthz");
            return { ok: true };
          }),
        }),
        exec: execFn,
        platform: "darwin",
        readStudio: async () => null,
      };
      const program = new Command();
      program.addCommand(uiCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]));

      expect(execFn).toHaveBeenCalledWith("open", ["http://127.0.0.1:7555"]);
      expect(logs.join("\n")).toContain("http://127.0.0.1:7555");
      expect(logs.join("\n")).not.toMatch(/not running/i);
    } finally {
      if (savedPort === undefined) delete process.env["OPENRIG_PORT"];
      else process.env["OPENRIG_PORT"] = savedPort;
      if (savedHost === undefined) delete process.env["OPENRIG_HOST"];
      else process.env["OPENRIG_HOST"] = savedHost;
    }
  });

  // Test 3: UI URL derives from daemon port (daemon serves the UI)
  it("UI URL derives from daemon port", async () => {
    const execFn = vi.fn(async () => {});
    const deps = runningDeps(9999, execFn);
    const program = new Command();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]));

    expect(execFn).toHaveBeenCalledWith("open", ["http://127.0.0.1:9999"]);
    expect(logs.join("\n")).toContain("http://127.0.0.1:9999");
  });

  // Test 4: a busy daemon (process alive, health check failing) -> the UI URL still opens.
  // Changed: this used to refuse. A busy daemon is not refused; the browser shows what it serves.
  it("busy daemon -> opens the UI URL", async () => {
    const execFn = vi.fn(async () => {});
    const deps: UiDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => {
          if (p === STATE_FILE) return JSON.stringify(runningState(7433));
          return null;
        }),
        isProcessAlive: vi.fn(() => true),
        fetch: vi.fn(async () => { throw new Error("refused"); }),
      }),
      exec: execFn,
      platform: "darwin",
      readStudio: async () => null,
      probeUi: async () => new Response("", { status: 200 }),
    };
    const program = new Command();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]));

    expect(execFn).toHaveBeenCalledWith("open", ["http://127.0.0.1:7433"]);
    expect(logs.join("\n")).not.toMatch(/did not respond/i);
  });

  // Test 5: createProgram: rig ui open mounted
  it("rig ui open is wired via createProgram", async () => {
    const execFn = vi.fn(async () => {});
    const deps: UiDeps = {
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn(() => false),
        fetch: vi.fn(async () => { throw new Error("refused"); }),
      }),
      exec: execFn,
    };
    const program = createProgram({ uiDeps: deps });
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]));
    expect(logs.join("\n")).toMatch(/not running/i);
  });

  // Test 6: open exec fails -> UI URL still printed, and why; the address is the useful result, so the exit isn't a failure
  it("open exec fails -> UI URL still printed + why + no failed exit", async () => {
    const execFn = vi.fn(async () => { throw new Error("no browser"); });
    const deps = runningDeps(7433, execFn);
    const program = new Command();
    program.addCommand(uiCommand(deps));

    const savedExitCode = process.exitCode;
    process.exitCode = undefined;

    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]));

    const output = logs.join("\n");
    // URL must be printed even when open fails
    expect(output).toContain("http://127.0.0.1:7433");
    // Why, and what to do
    expect(output).toContain("Couldn't open a browser here (no browser). Open the address above in your browser.");
    expect(process.exitCode).toBeUndefined();

    process.exitCode = savedExitCode;
  });

  // macOS `open` that runs and fails (no browser it can launch, no desktop session) writes LaunchServices' own error, with internal
  // codes; execFile puts it in the error's message. The person gets a plain reason and the exit code, never that text.
  it("a macOS open that fails says so plainly, without open's own error text", async () => {
    const raw = "Command failed: open http://127.0.0.1:7433\nThe application cannot be opened. (RBSRequestErrorDomain Code=5 \"Launch failed.\")";
    const execFn = vi.fn(async () => { throw Object.assign(new Error(raw), { code: 1, stderr: raw }); });
    const program = new Command();
    program.addCommand(uiCommand(runningDeps(7433, execFn)));
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;
    const output = (await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]))).join("\n");
    expect(output).toContain("http://127.0.0.1:7433");
    expect(output).toContain("Couldn't open a browser here (macOS couldn't launch a browser; open exited with code 1). Open the address above in your browser.");
    expect(output).not.toContain("RBSRequestErrorDomain");
    expect(process.exitCode).toBeUndefined();
    process.exitCode = savedExitCode;
  });

  // Test 7: Print always: even on success, URL is in output
  it("UI URL is always printed even on successful open", async () => {
    const execFn = vi.fn(async () => {});
    const deps = runningDeps(5555, execFn);
    const program = new Command();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]));

    expect(logs.join("\n")).toContain("http://127.0.0.1:5555");
    expect(execFn).toHaveBeenCalled();
  });

  // Test 8: OPENRIG_UI_URL override works even when daemon is stopped
  it("OPENRIG_UI_URL override works without daemon running", async () => {
    const prev = process.env["OPENRIG_UI_URL"];
    process.env["OPENRIG_UI_URL"] = "http://localhost:5173";
    try {
      const execFn = vi.fn(async () => {});
      // Daemon is down (no state file)
      const deps: UiDeps = {
        lifecycleDeps: mockLifecycleDeps({ exists: vi.fn(() => false) }),
        exec: execFn,
        platform: "darwin",
      };
      const program = new Command();
      program.addCommand(uiCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]));

      expect(execFn).toHaveBeenCalledWith("open", ["http://localhost:5173"]);
      expect(logs.join("\n")).toContain("http://localhost:5173");
      // Should NOT see "not running" error
      expect(logs.join("\n")).not.toMatch(/not running/i);
    } finally {
      if (prev === undefined) delete process.env["OPENRIG_UI_URL"];
      else process.env["OPENRIG_UI_URL"] = prev;
    }
  });

  it("daemon serving the UI off -> prints the enable and restart steps, exits 1, opens nothing", async () => {
    const execFn = vi.fn(async () => {});
    const deps = runningDeps(8888, execFn);
    deps.probeUi = vi.fn(async () => ({ status: 404, headers: new Headers({ "x-openrig-web-ui": "off" }) }));
    const prior = process.exitCode;
    process.exitCode = undefined;
    const program = new Command();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]).then(() => undefined));
    expect(process.exitCode).toBe(1);
    process.exitCode = prior;
    expect(deps.probeUi).toHaveBeenCalledWith("http://127.0.0.1:8888");
    expect(execFn).not.toHaveBeenCalled();
    expect(logs).toContain(UI_DISABLED_GUIDANCE);
    expect(UI_DISABLED_GUIDANCE).toContain("rig config set ui.enabled true");
    expect(UI_DISABLED_GUIDANCE).toMatch(/rig daemon stop.*rig daemon start/);
    expect(logs).not.toContain("http://127.0.0.1:8888");
  });

  it("an unanswered UI probe opens the URL as before", async () => {
    const execFn = vi.fn(async () => {});
    const deps = runningDeps(8888, execFn);
    deps.probeUi = vi.fn(async () => { throw new Error("connection refused"); });
    const program = new Command();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]).then(() => undefined));
    expect(execFn).toHaveBeenCalledWith("open", ["http://127.0.0.1:8888"]);
    expect(logs).not.toContain(UI_DISABLED_GUIDANCE);
  });

  // The platform's usual opener: macOS `open`; Linux `xdg-open` when a desktop display is set, launched detached because it can
  // otherwise wait on the browser. Where it can't open one, the printed address is the useful result: said why, not a failed exit.
  describe("on each platform", () => {
    const run = async (deps: UiDeps) => {
      const prior = process.exitCode;
      process.exitCode = undefined;
      const program = new Command();
      program.addCommand(uiCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]).then(() => undefined));
      const exitCode = process.exitCode;
      process.exitCode = prior;
      return { logs, exitCode };
    };

    it.each([{ DISPLAY: ":0" }, { WAYLAND_DISPLAY: "wayland-0" }])("Linux with a desktop display (%o) launches xdg-open with the address", async (env) => {
      const launch = vi.fn(async () => {});
      const deps: UiDeps = { ...runningDeps(8888), platform: "linux", env, launch };
      const { logs, exitCode } = await run(deps);
      expect(launch).toHaveBeenCalledWith("xdg-open", ["http://127.0.0.1:8888"]);
      expect(deps.exec).not.toHaveBeenCalled();
      expect(logs).toContain("http://127.0.0.1:8888");
      expect(logs.join("\n")).not.toMatch(/couldn't open/i);
      expect(exitCode).toBeUndefined();
    });

    it("Linux with no desktop display prints the address and says to open it, launching nothing", async () => {
      const launch = vi.fn(async () => {});
      const deps: UiDeps = { ...runningDeps(8888), platform: "linux", env: {}, launch };
      const { logs, exitCode } = await run(deps);
      expect(launch).not.toHaveBeenCalled();
      expect(deps.exec).not.toHaveBeenCalled();
      expect(logs).toContain("http://127.0.0.1:8888");
      expect(logs).toContain("Couldn't open a browser here (no desktop display is available). Open the address above in your browser.");
      expect(exitCode).toBeUndefined();
    });

    it("Linux without xdg-open prints the address and why", async () => {
      const launch = vi.fn(async () => { throw Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" }); });
      const deps: UiDeps = { ...runningDeps(8888), platform: "linux", env: { DISPLAY: ":0" }, launch };
      const { logs, exitCode } = await run(deps);
      expect(logs).toContain("http://127.0.0.1:8888");
      expect(logs).toContain("Couldn't open a browser here (xdg-open isn't installed). Open the address above in your browser.");
      expect(exitCode).toBeUndefined();
    });

    // Windows hands the address to the default browser through Start-Process, run by the System32 PowerShell with the
    // address as one quoted literal in an encoded script, so no shell re-reads it.
    const windowsScript = (args: string[]) => {
      expect(args.slice(0, -1)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
      return Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    };

    it("Windows opens the address in the default browser", async () => {
      const launch = vi.fn(async () => {});
      const deps: UiDeps = { ...runningDeps(8888), platform: "win32", env: { SystemRoot: "D:\\Windows" }, launch };
      const { logs, exitCode } = await run(deps);
      expect(launch).not.toHaveBeenCalled();
      expect(deps.exec).toHaveBeenCalledTimes(1);
      const [command, args] = vi.mocked(deps.exec).mock.calls[0]!;
      expect(command).toBe("D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      expect(windowsScript(args)).toBe("$ErrorActionPreference = 'Stop'; Start-Process -FilePath 'http://127.0.0.1:8888'");
      expect(logs).toContain("http://127.0.0.1:8888");
      expect(logs.join("\n")).not.toMatch(/couldn't open/i);
      expect(exitCode).toBeUndefined();
    });

    it("Windows keeps an override address with quotes and spaces as one literal", async () => {
      vi.stubEnv("OPENRIG_UI_URL", "http://localhost:5173/?q=it's here&x=$(y)");
      try {
        const deps: UiDeps = { ...runningDeps(8888), platform: "win32", env: {} };
        const { logs } = await run(deps);
        const [command, args] = vi.mocked(deps.exec).mock.calls[0]!;
        expect(command).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        expect(windowsScript(args)).toBe("$ErrorActionPreference = 'Stop'; Start-Process -FilePath 'http://localhost:5173/?q=it''s here&x=$(y)'");
        expect(logs).toContain("http://localhost:5173/?q=it's here&x=$(y)");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("Windows says why when the browser can't be started, printing the address", async () => {
      const exec = vi.fn(async () => { throw new Error("Start-Process failed"); });
      const deps: UiDeps = { ...runningDeps(8888, exec), platform: "win32", env: {} };
      const { logs, exitCode } = await run(deps);
      expect(logs).toContain("http://127.0.0.1:8888");
      expect(logs).toContain("Couldn't open a browser here (Start-Process failed). Open the address above in your browser.");
      expect(exitCode).toBeUndefined();
    });

    it("another platform prints the address and why, launching nothing", async () => {
      const launch = vi.fn(async () => {});
      const deps: UiDeps = { ...runningDeps(8888), platform: "freebsd", env: {}, launch };
      const { logs, exitCode } = await run(deps);
      expect(launch).not.toHaveBeenCalled();
      expect(deps.exec).not.toHaveBeenCalled();
      expect(logs).toContain("Couldn't open a browser here (no browser opener is known on freebsd). Open the address above in your browser.");
      expect(exitCode).toBeUndefined();
    });
  });
});


describe("rig ui disable-extension", () => {
  it("sends the operator bearer when the daemon's terminal credential differs", async () => {
    const operator = "synthetic-recovery-operator", terminal = "synthetic-recovery-terminal";
    const seen: { path: string | undefined; authorization: string | undefined }[] = [];
    const server = createServer((req, res) => {
      req.resume();
      seen.push({ path: req.url, authorization: req.headers.authorization });
      const admitted = req.method === "POST" && req.headers.authorization === `Bearer ${operator}`;
      res.writeHead(admitted ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(admitted ? { archived: "/fixture/disabled/files", ready: true } : { error: "operator bearer required" }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture listener has no port");
    const prior = process.exitCode;
    try {
      vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${address.port}`);
      vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", operator);
      vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", terminal);
      process.exitCode = undefined;
      const program = new Command();
      program.addCommand(uiCommand(runningDeps(address.port)));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "disable-extension", "files", "--json"]).then(() => undefined));
      expect(seen).toEqual([{ path: "/api/studio/extensions/app/files/disable", authorization: `Bearer ${operator}` }]);
      expect(process.exitCode).not.toBe(1);
      expect(logs).toContain(JSON.stringify({ archived: "/fixture/disabled/files", ready: true }));
      expect(logs.join("\n")).not.toContain(operator);
    } finally {
      process.exitCode = prior;
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  // Turn on an app the Studio ships (Observatory, for one, ships off): the daemon runs the release's own SDK steps.
  describe("rig ui enable-app and rig ui apps", () => {
    async function withDaemon(answer: { status: number; body: unknown }, run: (port: number, seen: Array<{ path?: string; method?: string; authorization?: string; body: unknown }>) => Promise<void>) {
      const seen: Array<{ path?: string; method?: string; authorization?: string; body: unknown }> = [];
      const server = createServer((req, res) => {
        let raw = "";
        req.on("data", chunk => { raw += chunk; });
        req.on("end", () => {
          seen.push({ path: req.url, method: req.method, authorization: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
          res.writeHead(answer.status, { "content-type": "application/json" });
          res.end(JSON.stringify(answer.body));
        });
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture listener has no port");
      const prior = process.exitCode;
      try {
        vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${address.port}`);
        vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "synthetic-enable-operator");
        process.exitCode = undefined;
        await run(address.port, seen);
      } finally {
        process.exitCode = prior;
        vi.unstubAllEnvs();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    }
    const runIn = async (port: number, args: string[]) => {
      const program = new Command();
      program.addCommand(uiCommand(runningDeps(port)));
      return captureLogs(() => program.parseAsync(["node", "rig", "ui", ...args]).then(() => undefined));
    };
    const parsed = (lines: string[]) => lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

    it("enable-app sends the id with the operator bearer and says the app is on", async () => {
      await withDaemon({ status: 200, body: { id: "observatory", name: "Observatory", state: "active" } }, async (port, seen) => {
        const logs = await runIn(port, ["enable-app", "observatory"]);
        expect(seen).toEqual([{ path: "/api/studio/apps/enable", method: "POST", authorization: "Bearer synthetic-enable-operator", body: { id: "observatory" } }]);
        expect(logs).toContain("Observatory is on in Studio's Apps. Studio restarted to start it; open pages reconnect by themselves.");
        expect(process.exitCode).not.toBe(1);
      });
    });

    it("enable-app ends with the app's own link when Core gives Studio's address, so an agent can hand the person a link", async () => {
      await withDaemon({ status: 200, body: { id: "observatory", name: "Observatory", state: "active", url: "http://127.0.0.1:24463/" } }, async port => {
        expect(await runIn(port, ["enable-app", "observatory"])).toContain("Observatory is on in Studio's Apps. Studio restarted to start it; open pages reconnect by themselves. Open it: http://127.0.0.1:24463/apps/observatory");
      });
      await withDaemon({ status: 200, body: { id: "observatory", name: "Observatory", state: "active", already: true, url: "http://127.0.0.1:24463" } }, async port => {
        expect(await runIn(port, ["enable-app", "observatory"])).toContain("Observatory is already on in Studio's Apps. Open it: http://127.0.0.1:24463/apps/observatory");
      });
      // An address that isn't a plain http(s) one is never printed as a link.
      await withDaemon({ status: 200, body: { id: "observatory", name: "Observatory", state: "active", url: "javascript:alert(1)" } }, async port => {
        expect((await runIn(port, ["enable-app", "observatory"])).join("\n")).not.toContain("Open it");
      });
    });

    it("already configured but not confirmed running: says so rather than 'already on'", async () => {
      await withDaemon({ status: 200, body: { id: "observatory", name: "Observatory", state: "pending", already: true } }, async port => {
        expect(await runIn(port, ["enable-app", "observatory"])).toContain("Observatory is on, but Studio hasn't confirmed it's running yet. Open Apps in a moment.");
        expect(process.exitCode).not.toBe(1);
      });
    });

    it("an app already on says so, and exits 0", async () => {
      await withDaemon({ status: 200, body: { id: "observatory", name: "Observatory", state: "active", already: true } }, async port => {
        expect(await runIn(port, ["enable-app", "observatory"])).toContain("Observatory is already on in Studio's Apps.");
        expect(process.exitCode).not.toBe(1);
      });
    });

    it("a failed start says why and exits 1; --json prints the report", async () => {
      const report = { id: "observatory", name: "Observatory", state: "failed", error: "observatory: surface entry missing (index.html)" };
      await withDaemon({ status: 200, body: report }, async port => {
        expect((await runIn(port, ["enable-app", "observatory"])).join("\n")).toContain("Observatory was turned on but didn't start: observatory: surface entry missing (index.html)");
        expect(process.exitCode).toBe(1);
        process.exitCode = undefined;
        expect(await runIn(port, ["enable-app", "observatory", "--json"])).toContain(JSON.stringify(report));
      });
    });

    it("an app the Studio doesn't ship: the daemon's words, exit 1; under --json, refused", async () => {
      const words = "This Studio doesn't ship an app called board. It ships: files, observatory.";
      await withDaemon({ status: 404, body: { error: "app_not_shipped", message: words } }, async port => {
        expect(await runIn(port, ["enable-app", "board"])).toContain(words);
        expect(process.exitCode).toBe(1);
        process.exitCode = undefined;
        expect(parsed(await runIn(port, ["enable-app", "board", "--json"]))).toContainEqual({ state: "refused", status: 404, error: "app_not_shipped", message: words });
        expect(process.exitCode).toBe(1);
      });
    });

    it("rig ui apps lists what the Studio ships, on or off, with the command to turn one on", async () => {
      const apps = [{ id: "files", name: "Files", on: true }, { id: "observatory", name: "Observatory", on: false }];
      await withDaemon({ status: 200, body: { apps } }, async (port, seen) => {
        const logs = (await runIn(port, ["apps"])).join("\n");
        expect(seen).toEqual([{ path: "/api/studio/apps/shipped", method: "GET", authorization: "Bearer synthetic-enable-operator", body: null }]);
        expect(logs).toMatch(/files\s+Files\s+on/);
        expect(logs).toMatch(/observatory\s+Observatory\s+off/);
        expect(logs).toContain("rig ui enable-app <id>");
        expect(parsed(await runIn(port, ["apps", "--json"]))).toContainEqual({ apps });
      });
    });
  });

  describe("rig ui install-app", () => {
    async function withDaemon(answer: { status: number; body: unknown }, run: (port: number, seen: Array<{ path?: string; authorization?: string; body: unknown }>) => Promise<void>) {
      const seen: Array<{ path?: string; authorization?: string; body: unknown }> = [];
      const server = createServer((req, res) => {
        let raw = "";
        req.on("data", chunk => { raw += chunk; });
        req.on("end", () => {
          seen.push({ path: req.url, authorization: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
          res.writeHead(answer.status, { "content-type": "application/json" });
          res.end(JSON.stringify(answer.body));
        });
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture listener has no port");
      const prior = process.exitCode;
      try {
        vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${address.port}`);
        vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "synthetic-install-operator");
        process.exitCode = undefined;
        await run(address.port, seen);
      } finally {
        process.exitCode = prior;
        vi.unstubAllEnvs();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    }
    const runIn = async (port: number, args: string[]) => {
      const program = new Command();
      program.addCommand(uiCommand(runningDeps(port)));
      return captureLogs(() => program.parseAsync(["node", "rig", "ui", "install-app", ...args]).then(() => undefined));
    };

    // An agent with only `rig` built a plain page; the help says where an app comes from.
    it("its help names the building-studio-apps skill and the SDK's runnable scaffolder, and `rig ui` says it adds apps", () => {
      const ui = uiCommand(runningDeps(1));
      expect(ui.description()).toContain("add an app");
      const install = ui.commands.find(c => c.name() === "install-app")!;
      let out = "";
      install.configureOutput({ writeOut: (text: string) => { out += text; } });
      install.outputHelp();
      expect(out).toContain("building-studio-apps skill");
      // The scaffolder ships inside the Studio SDK (it isn't a published command), so the help gives the form the skill runs.
      expect(out).toContain("node <sdk>/create-studio/index.mjs <name> --app");
      expect(out).toContain("node_modules/@openrig/studio");
      expect(out).not.toMatch(/(^|[^/])create-studio <name>/);
    });

    it("sends absolute folders with the operator bearer and says the app is in Apps", async () => {
      await withDaemon({ status: 200, body: { id: "releases", name: "Releases", state: "active", output: "" } }, async (port, seen) => {
        // Resolved first: on Windows the command resolves these to drive paths (the Windows job, review round on the PR).
        const provider = nodePath.resolve("/abs/releases-provider"), release = nodePath.resolve("/abs/releases");
        const logs = await runIn(port, ["apps/releases", "--provider", provider]);
        expect(seen).toEqual([{ path: "/api/studio/apps/install", authorization: "Bearer synthetic-install-operator",
          body: { source: nodePath.resolve("apps/releases"), provider } }]);
        expect(logs).toContain("Releases is in Studio's Apps.");
        expect(process.exitCode).not.toBe(1);
        await runIn(port, [release, "--replace"]);
        expect(seen[1]?.body).toEqual({ source: release, replace: true });
      });
    });

    it("a failed start: says why and to add it again with --replace, and exits 1; --json prints the report", async () => {
      const report = { id: "releases", name: "Releases", state: "failed", error: "provider import failed", missing: ["ffmpeg"], output: "" };
      await withDaemon({ status: 200, body: report }, async port => {
        const logs = await runIn(port, ["/abs/releases"]);
        expect(logs.join("\n")).toContain("Releases was added but didn't start: provider import failed (missing: ffmpeg)");
        expect(logs.join("\n")).toContain("Fix it and add it again with --replace.");
        // Not disable-extension: that recovery archives an override and leaves the id enabled, so a custom app reads "missing".
        expect(logs.join("\n")).not.toContain("disable-extension");
        expect(process.exitCode).toBe(1);
        process.exitCode = undefined;
        expect(await runIn(port, ["/abs/releases", "--json"])).toContain(JSON.stringify(report));
      });
    });

    it("a refusal: prints the installer's words and exits 1", async () => {
      await withDaemon({ status: 422, body: { error: "app_refused", message: "app.json: entry \"dist/app.js\" does not exist" } }, async port => {
        const logs = await runIn(port, ["/abs/releases"]);
        expect(logs).toContain("app.json: entry \"dist/app.js\" does not exist");
        expect(process.exitCode).toBe(1);
        // --json: the refusal is one JSON line, so an agent parsing the answer gets one.
        process.exitCode = undefined;
        const json = await runIn(port, ["/abs/releases", "--json"]);
        expect(json.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)).toContainEqual(
          { state: "refused", status: 422, error: "app_refused", message: "app.json: entry \"dist/app.js\" does not exist" });
        expect(process.exitCode).toBe(1);
      });
    });


    it("an app copied but not enabled is 'partial' under --json, never 'refused', with the daemon's code and words", async () => {
      const words = "The app was installed but could not be enabled. Resolve the settings error, then add it again with --replace.";
      await withDaemon({ status: 409, body: { error: "app_partly_added", message: words } }, async port => {
        const json = (await runIn(port, [nodePath.resolve("/abs/releases"), "--json"])).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        expect(json).toContainEqual({ state: "partial", status: 409, error: "app_partly_added", message: words });
        expect(process.exitCode).toBe(1);
      });
    });

    it("an installer stopped partway is never 'refused' under --json: it says unknown, with the daemon's code and words", async () => {
      const words = "The installer was stopped after 120 seconds before it finished, so the app may be partly added. Check Studio's Apps, then add it again with --replace.";
      await withDaemon({ status: 500, body: { error: "installer_stopped", message: words } }, async port => {
        const logs = await runIn(port, [nodePath.resolve("/abs/releases")]);
        expect(logs).toContain(words);
        expect(process.exitCode).toBe(1);
        process.exitCode = undefined;
        const json = (await runIn(port, [nodePath.resolve("/abs/releases"), "--json"])).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        expect(json).toContainEqual({ state: "unknown", status: 500, error: "installer_stopped", message: words });
        expect(process.exitCode).toBe(1);
      });
    });
    const parsed = (lines: string[]) => lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

    it("--json with the daemon stopped: the shared not-running error as JSON, exit 1", async () => {
      const program = new Command();
      // Stopped: no state file and nothing answers on the port.
      program.addCommand(uiCommand({ ...runningDeps(1), lifecycleDeps: mockLifecycleDeps({ fetch: vi.fn(async () => { throw new Error("connect ECONNREFUSED"); }) }) }));
      const prior = process.exitCode;
      try {
        process.exitCode = undefined;
        const out = parsed(await captureLogs(() => program.parseAsync(["node", "rig", "ui", "install-app", "/abs/releases", "--json"])));
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ ok: false, error: { code: "daemon_not_running", outcome: "not_delivered" } });
        expect(process.exitCode).toBe(1);
      } finally { process.exitCode = prior; }
    });

    it("--json when the connection drops mid-request: the shared transport error (it may have been added), never 'refused'", async () => {
      const server = createServer((req) => { req.socket.destroy(); });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("fixture listener has no port");
      const prior = process.exitCode;
      try {
        vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${address.port}`);
        vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", "synthetic-install-operator");
        process.exitCode = undefined;
        const out = parsed(await runIn(address.port, ["/abs/releases", "--json"]));
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ ok: false });
        expect(out[0].state).toBeUndefined();
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = prior;
        vi.unstubAllEnvs();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    });
  });

  // Studio first: a daemon that serves Studio gets no word about the older web UI.
  describe("with Studio", () => {
    it("ready: opens Studio's own address, with no maintenance notice", async () => {
      const execFn = vi.fn(async () => {});
      const deps: UiDeps = { ...runningDeps(8888, execFn), readStudio: vi.fn(async () => ({ state: "ready", url: "http://127.0.0.1:36187" })) };
      const program = new Command();
      program.addCommand(uiCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]).then(() => undefined));
      expect(deps.readStudio).toHaveBeenCalledWith("http://127.0.0.1:8888");
      expect(execFn).toHaveBeenCalledWith("open", ["http://127.0.0.1:36187"]);
      expect(logs).toContain("http://127.0.0.1:36187");
      expect(logs).not.toContain(UI_MAINTENANCE_NOTICE);
    });

    it("starting: opens the daemon's address, which shows Studio's state, with no maintenance notice", async () => {
      const execFn = vi.fn(async () => {});
      const deps: UiDeps = { ...runningDeps(8888, execFn), readStudio: vi.fn(async () => ({ state: "starting" })) };
      const program = new Command();
      program.addCommand(uiCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]).then(() => undefined));
      expect(execFn).toHaveBeenCalledWith("open", ["http://127.0.0.1:8888"]);
      expect(logs).not.toContain(UI_MAINTENANCE_NOTICE);
    });

    it("none reported: the older UI and its notice, as before", async () => {
      const execFn = vi.fn(async () => {});
      const deps = runningDeps(8888, execFn);
      const program = new Command();
      program.addCommand(uiCommand(deps));
      const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]).then(() => undefined));
      expect(execFn).toHaveBeenCalledWith("open", ["http://127.0.0.1:8888"]);
      expect(logs).toContain(UI_MAINTENANCE_NOTICE);
    });
  });
});

// An agent can get Studio's address without a shell variable (`curl "$OPENRIG_URL/healthz"` can stop at a permission prompt, since
// a command with a variable can't be checked before it runs): `rig ui open --print` gives it as a plain rig command, and opens nothing.
describe("rig ui open --print", () => {
  it("prints Studio's address when it's ready, and opens no browser", async () => {
    const execFn = vi.fn(async () => {});
    const deps: UiDeps = { ...runningDeps(8888, execFn), readStudio: vi.fn(async () => ({ state: "ready", url: "http://127.0.0.1:26388" })) };
    const program = new Command();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open", "--print"]));
    expect(logs).toEqual(["http://127.0.0.1:26388"]);
    expect(execFn).not.toHaveBeenCalled();
  });

  it("prints the daemon's address when Studio isn't ready, and opens no browser", async () => {
    const execFn = vi.fn(async () => {});
    const deps: UiDeps = { ...runningDeps(8888, execFn), readStudio: vi.fn(async () => ({ state: "starting" })) };
    const program = new Command();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open", "--print"]));
    expect(logs).toEqual(["http://127.0.0.1:8888"]);
    expect(execFn).not.toHaveBeenCalled();
  });
});

describe("rig ui open --json", () => {
  async function report(readStudio: UiDeps["readStudio"]) {
    const deps: UiDeps = { ...runningDeps(8888), readStudio };
    const program = new Command().exitOverride();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open", "--json"]));
    expect(deps.exec).not.toHaveBeenCalled();
    expect(logs).toHaveLength(1);
    return JSON.parse(logs[0]!);
  }

  it.each([
    { state: "ready", mode: "local", url: "http://127.0.0.1:9440",
      serveConfig: { state: "read" }, served: { origins: ["https://team.example.ts.net", "https://public.example.ts.net:8443"], publicOrigins: ["https://public.example.ts.net:8443"] } },
    { state: "ready", mode: "local", url: "http://127.0.0.1:9440",
      serveConfig: { state: "read" }, served: { origins: [], publicOrigins: [] } },
    { state: "ready", mode: "local", url: "http://127.0.0.1:9440",
      serveConfig: { state: "unread", reason: "tailscaled unavailable", since: "2026-12-13T00:00:00Z" },
      served: { origins: ["https://old.example.ts.net"], publicOrigins: [] } },
    { state: "ready", mode: "door", url: "https://studio.example.test" },
    { state: "ready", url: "http://127.0.0.1:9440" },
    { state: "starting" },
    { state: "failed", reason: "workspace unavailable" },
    null,
  ])("reports the daemon's complete Studio answer without selecting a served address: %j", async (studio) => {
    expect(await report(async () => studio)).toEqual({
      url: studio?.state === "ready" && studio.url ? studio.url : "http://127.0.0.1:8888",
      studio, studioRead: "read",
    });
  });

  it("keeps an unread health answer distinct from no Studio", async () => {
    expect(await report(async () => { throw new Error("health timed out"); })).toEqual({
      url: "http://127.0.0.1:8888", studio: null, studioRead: "unread", reason: "health timed out",
    });
  });

  it("says an explicit UI override skipped discovery and opens nothing", async () => {
    const prior = process.env.OPENRIG_UI_URL;
    process.env.OPENRIG_UI_URL = "https://selected.example.test";
    try {
      const read = vi.fn(async () => null);
      expect(await report(read)).toEqual({
        url: "https://selected.example.test", studio: null, studioRead: "skipped", reason: "UI URL override; daemon was not read",
      });
      expect(read).not.toHaveBeenCalled();
    } finally {
      if (prior === undefined) delete process.env.OPENRIG_UI_URL; else process.env.OPENRIG_UI_URL = prior;
    }
  });
});

// The classic UI has its own address on the daemon, which serves it only to the daemon's own computer.
describe("rig ui open --classic", () => {
  // A daemon whose daemon.json names this host, so its address is http://<host>:8888.
  function depsAt(host: string): UiDeps {
    return {
      ...runningDeps(8888),
      lifecycleDeps: mockLifecycleDeps({
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify({ ...runningState(8888), host }) : null),
        fetch: vi.fn(async () => ({ ok: true })),
      }),
    };
  }

  async function run(deps: UiDeps, ...flags: string[]) {
    const prior = process.exitCode;
    process.exitCode = undefined;
    const program = new Command();
    program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open", "--classic", ...flags]).then(() => undefined));
    const exitCode = process.exitCode;
    process.exitCode = prior;
    return { logs, exitCode };
  }

  it("opens the daemon's /classic/ address with the older UI's notice, whatever Studio's state", async () => {
    const deps: UiDeps = { ...runningDeps(8888), readStudio: vi.fn(async () => ({ state: "ready", url: "http://127.0.0.1:9440" })) };
    const { logs, exitCode } = await run(deps);
    expect(deps.probeUi).toHaveBeenCalledWith("http://127.0.0.1:8888/classic/");
    expect(deps.readStudio).not.toHaveBeenCalled();
    expect(deps.exec).toHaveBeenCalledWith("open", ["http://127.0.0.1:8888/classic/"]);
    expect(logs).toContain("http://127.0.0.1:8888/classic/");
    expect(logs).toContain(UI_MAINTENANCE_NOTICE);
    expect(exitCode).toBeUndefined();
  });

  it("--print prints the classic address and opens nothing; --json says Studio wasn't read", async () => {
    const printed = runningDeps(8888);
    expect((await run(printed, "--print")).logs).toEqual(["http://127.0.0.1:8888/classic/"]);
    expect(printed.exec).not.toHaveBeenCalled();
    const json = runningDeps(8888);
    const { logs } = await run(json, "--json");
    expect(logs.map((line) => JSON.parse(line))).toEqual([
      { url: "http://127.0.0.1:8888/classic/", studio: null, studioRead: "skipped", reason: "classic UI requested; Studio was not read" }]);
    expect(json.exec).not.toHaveBeenCalled();
  });

  it("opens a daemon listening on every address through loopback", async () => {
    const deps = depsAt("0.0.0.0");
    const { exitCode } = await run(deps);
    expect(deps.exec).toHaveBeenCalledWith("open", ["http://127.0.0.1:8888/classic/"]);
    expect(exitCode).toBeUndefined();
  });

  it("with the web UI off, prints the enable steps and opens nothing", async () => {
    const deps = runningDeps(8888);
    deps.probeUi = vi.fn(async () => ({ status: 404, headers: new Headers({ "x-openrig-web-ui": "off" }) }));
    const { logs, exitCode } = await run(deps);
    expect(deps.probeUi).toHaveBeenCalledWith("http://127.0.0.1:8888/classic/");
    expect(logs).toContain(UI_DISABLED_GUIDANCE);
    expect(deps.exec).not.toHaveBeenCalled();
    expect(exitCode).toBe(1);
  });

  it("refuses a daemon on another computer in one line, exits 1 and opens nothing", async () => {
    const deps = depsAt("192.0.2.10");
    const { logs, exitCode } = await run(deps);
    expect(logs).toEqual([CLASSIC_UI_LOCAL_ONLY]);
    expect(CLASSIC_UI_LOCAL_ONLY).toBe("The classic UI is served only on the daemon's own computer. Run `rig ui open --classic` there.");
    expect(exitCode).toBe(1);
    expect(deps.exec).not.toHaveBeenCalled();
    expect(deps.probeUi).not.toHaveBeenCalled();
  });

  it("refuses a UI override on another computer; a loopback override opens its own /classic/ address", async () => {
    try {
      vi.stubEnv("OPENRIG_UI_URL", "https://ui.example.test");
      const remote = runningDeps(8888);
      const refused = await run(remote);
      expect(refused.logs).toEqual([CLASSIC_UI_LOCAL_ONLY]);
      expect(refused.exitCode).toBe(1);
      expect(remote.exec).not.toHaveBeenCalled();

      vi.stubEnv("OPENRIG_UI_URL", "http://localhost:5173/");
      const local = runningDeps(8888);
      const opened = await run(local);
      expect(local.exec).toHaveBeenCalledWith("open", ["http://localhost:5173/classic/"]);
      expect(opened.exitCode).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("help names the address and says the classic UI will be removed in a later release, naming no version", () => {
    const open = uiCommand(runningDeps(8888)).commands.find((command) => command.name() === "open")!;
    const help = open.options.find((option) => option.long === "--classic")!.description;
    expect(help).toContain("http://127.0.0.1:<daemon port>/classic/");
    expect(help).toContain("will be removed in a later release");
    expect(help.replace("http://127.0.0.1:<daemon port>/classic/", "")).not.toMatch(/\d/);
  });

  it.each([
    ["http://127.0.0.1:7433", "http://127.0.0.1:7433/classic/"],
    ["http://localhost:7433/", "http://localhost:7433/classic/"],
    ["http://[::1]:7433", "http://[::1]:7433/classic/"],
    ["http://0.0.0.0:7433", "http://127.0.0.1:7433/classic/"],
    ["http://[::]:7433", "http://127.0.0.1:7433/classic/"],
    ["http://192.0.2.10:7433", null],
    ["http://100.64.0.7:7433", null],
    ["https://box.example.ts.net", null],
    ["not a url", null],
  ])("classicUiUrl(%s) is %s", (base, expected) => {
    expect(classicUiUrl(base)).toBe(expected);
  });
});

describe("rig ui open with the daemon stopped", () => {
  // A person who just set up by hand (rig setup, then rig ui open) is told the next step, not only that the daemon isn't running.
  it("says to start the daemon, then run rig ui open again", async () => {
    const deps: UiDeps = { lifecycleDeps: mockLifecycleDeps({ readFile: vi.fn(() => null), exists: vi.fn(() => false), fetch: vi.fn(async () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); }) }), exec: vi.fn(async () => "") } as unknown as UiDeps;
    const program = new Command(); program.exitOverride(); program.addCommand(uiCommand(deps));
    const logs = await captureLogs(() => program.parseAsync(["node", "rig", "ui", "open"]).catch(() => undefined));
    const text = logs.join("\n");
    expect(text).toContain("Error: Daemon not running.");
    expect(text).toContain("Start it with 'rig daemon start', then run 'rig ui open' again.");
    process.exitCode = undefined;
  });
});
