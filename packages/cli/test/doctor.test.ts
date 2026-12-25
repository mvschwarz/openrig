import { describe, it, expect, vi } from "vitest";
import { createProgram } from "../src/index.js";
import { Command } from "commander";
import { doctorCommand, runDoctorChecks, readLiveSpecNodes, type DoctorDeps } from "../src/commands/doctor.js";
import { DaemonClient } from "../src/client.js";
import { resolveCmuxSettingsPath } from "../src/cmux-config.js";
import type { NetworkInterfaceInfo } from "node:os";

const CMUX_SETTINGS_PATH = resolveCmuxSettingsPath();

const defaultConfig = {
  daemon: { port: 7433, host: "127.0.0.1" },
  db: { path: "/tmp/openrig/openrig.sqlite" },
  transcripts: { enabled: true, path: "/tmp/openrig/transcripts" },
};

function makeDeps(overrides?: Partial<DoctorDeps>): DoctorDeps {
  return {
    exists: () => true,
    baseDir: "/install/cli/dist",
    readFile: () => null,
    exec: (cmd: string) => {
      if (cmd === "tmux -V") return "tmux 3.4\n";
      if (cmd === "cmux capabilities --json") return '{"capabilities":["surface.focus"]}\n';
      if (cmd === "cmux --help") return "cmux help\n";
      return "";
    },
    checkPort: async () => true,
    configStore: { resolve: () => defaultConfig },
    platform: "darwin",
    mkdirp: () => {},
    checkWritable: () => {},
    openSqlite: async () => ({ ok: true }),
    ...overrides,
  };
}

describe("runDoctorChecks", () => {
  it("monorepo command-dir base resolves via the same daemon root seam as daemon start", () => {
    const deps = makeDeps({
      baseDir: "/Users/example/code/openrig/packages/cli/src/commands",
      exists: (p) =>
        p === "/Users/example/code/openrig/packages/daemon/dist/index.js"
        || p === "/Users/example/code/openrig/packages/ui/dist/index.html",
    });

    const { checks } = runDoctorChecks(deps);
    expect(checks.find((c) => c.name === "daemon_dist")?.status).toBe("pass");
    expect(checks.find((c) => c.name === "ui_dist")?.status).toBe("pass");
  });

  it("daemon dist found -> pass", () => {
    const deps = makeDeps({ exists: (p) => p.endsWith("dist/index.js") || p.endsWith("index.html") });
    const { checks } = runDoctorChecks(deps);
    const daemonCheck = checks.find((c) => c.name === "daemon_dist");
    expect(daemonCheck?.status).toBe("pass");
  });

  it("#980: a tmux whose server exits on capture-pane -p fails tmux_capture with the fix; a working one passes", () => {
    const base = makeDeps();
    const bounds: Array<number | undefined> = [];
    const crashing = makeDeps({ exec: (cmd: string, opts?: { timeoutMs?: number }) => {
      if (cmd.includes("openrig-check-")) bounds.push(opts?.timeoutMs);
      if (cmd.includes("capture-pane -p")) throw new Error("server exited unexpectedly");
      if (cmd === "tmux -V") return "tmux next-3.4\n";
      return base.exec(cmd);
    } });
    const failed = runDoctorChecks(crashing).checks.find((c) => c.name === "tmux_capture");
    // Every probe command reaches doctor's runner with its bound: create, capture and cleanup.
    expect(bounds).toHaveLength(3);
    expect(bounds.every((b) => typeof b === "number" && b > 0)).toBe(true);
    expect(failed).toMatchObject({ status: "fail", message: expect.stringContaining("tmux next-3.4") });
    expect(failed?.message).toContain("server exited unexpectedly");
    expect(failed?.reason).toContain("#980");
    expect(failed?.fix).toMatch(/first on your PATH/);
    expect(runDoctorChecks(base).checks.find((c) => c.name === "tmux_capture")).toMatchObject({ status: "pass" });
  });

  it("gives native Windows guidance when the capture probe fails", () => {
    const base = makeDeps();
    const deps = makeDeps({ platform: "win32", exec: (cmd, opts) => {
      if (cmd.includes("capture-pane -p")) throw new Error("capture failed");
      return base.exec(cmd, opts);
    } });
    const check = runDoctorChecks(deps).checks.find(c => c.name === "tmux_capture");
    expect(check).toMatchObject({ status: "fail", fix: expect.stringContaining("psmux") });
    expect(check?.fix).not.toContain("/usr/local/bin");
  });

  it("daemon dist missing -> fail with guidance", () => {
    const deps = makeDeps({ exists: () => false });
    const { checks } = runDoctorChecks(deps);
    const daemonCheck = checks.find((c) => c.name === "daemon_dist");
    expect(daemonCheck?.status).toBe("fail");
    expect(daemonCheck?.reason).toBeTruthy();
    expect(daemonCheck?.fix).toBeTruthy();
  });

  it("UI dist found -> pass", () => {
    const deps = makeDeps({ exists: (p) => p.endsWith("index.html") || p.endsWith("dist/index.js") });
    const { checks } = runDoctorChecks(deps);
    const uiCheck = checks.find((c) => c.name === "ui_dist");
    expect(uiCheck?.status).toBe("pass");
  });

  it("UI dist missing -> fail with guidance", () => {
    const deps = makeDeps({ exists: (p) => p.endsWith("dist/index.js") }); // daemon exists but not UI
    const { checks } = runDoctorChecks(deps);
    const uiCheck = checks.find((c) => c.name === "ui_dist");
    expect(uiCheck?.status).toBe("fail");
    expect(uiCheck?.reason).toContain("UI");
    expect(uiCheck?.fix).toBeTruthy();
  });

  it("tmux available -> pass", () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "tmux list-sessions") return "";
        if (cmd === "tmux show-options -gqv mouse") return "on\n";
        return "";
      },
    });
    const { checks } = runDoctorChecks(deps);
    const tmuxCheck = checks.find((c) => c.name === "tmux");
    expect(tmuxCheck?.status).toBe("pass");
  });

  it("tmux installed but default control socket unhealthy -> fail with attention guidance", () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "tmux list-sessions") throw new Error("server exited unexpectedly");
        if (cmd === "cmux capabilities --json") return '{"capabilities":["surface.focus"]}\n';
        if (cmd === "cmux --help") return "cmux help\n";
        return "";
      },
    });

    const { checks } = runDoctorChecks(deps);
    const tmuxCheck = checks.find((c) => c.name === "tmux");

    expect(tmuxCheck?.status).toBe("fail");
    expect(tmuxCheck?.message).toContain("control socket");
    expect(tmuxCheck?.reason).toContain("server exited unexpectedly");
    expect(tmuxCheck?.fix).toContain("restart the default tmux server");
  });

  it("tmux mouse enabled on macOS -> pass", () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "tmux show-options -gqv mouse") return "on\n";
        if (cmd === "cmux capabilities --json") return '{"capabilities":["surface.focus"]}\n';
        if (cmd === "cmux --help") return "cmux help\n";
        return "";
      },
    });
    const { checks } = runDoctorChecks(deps);
    const mouseCheck = checks.find((c) => c.name === "tmux_mouse");
    expect(mouseCheck?.status).toBe("pass");
    expect(mouseCheck?.message).toContain("enabled");
  });

  it("tmux mouse disabled on macOS -> warn with exact fix", () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "tmux show-options -gqv mouse") return "off\n";
        if (cmd === "cmux capabilities --json") return '{"capabilities":["surface.focus"]}\n';
        if (cmd === "cmux --help") return "cmux help\n";
        return "";
      },
    });
    const { checks } = runDoctorChecks(deps);
    const mouseCheck = checks.find((c) => c.name === "tmux_mouse");
    expect(mouseCheck?.status).toBe("warn");
    expect(mouseCheck?.message).toContain("disabled");
    expect(mouseCheck?.fix).toContain("tmux set -g mouse on");
    expect(mouseCheck?.fix).toContain("~/.tmux.conf");
    expect(mouseCheck?.fix).toContain("tmux source-file ~/.tmux.conf");
  });

  it("tmux missing -> fail with guidance", () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "tmux -V") throw Object.assign(new Error("Command failed: tmux -V\n/bin/sh: 1: tmux: not found"), { status: 127 });
        return "";
      },
    });
    const { checks } = runDoctorChecks(deps);
    const tmuxCheck = checks.find((c) => c.name === "tmux");
    expect(tmuxCheck?.status).toBe("fail");
    expect(tmuxCheck?.fix).toContain("brew");
  });

  // A Codex sandbox refused to start the check's process; "tmux not found" sent the agent to install a tmux it had.
  it.each(["EPERM", "EACCES"])("tmux refused permission to run (%s) -> says so, not 'not found' or install", (code) => {
    const deps = makeDeps({
      platform: "win32",
      exec: (cmd: string) => {
        if (cmd === "tmux -V") throw Object.assign(new Error(`spawnSync /bin/sh ${code}`), { code });
        return "";
      },
    });
    const { checks } = runDoctorChecks(deps);
    const tmuxCheck = checks.find((c) => c.name === "tmux");
    expect(tmuxCheck?.status).toBe("fail");
    expect(tmuxCheck?.message).toBe(`tmux couldn't be run from this shell (spawnSync /bin/sh ${code}).`);
    expect(tmuxCheck?.message).not.toContain("not found");
    expect(tmuxCheck?.fix).toContain("Get-Command tmux");
    expect(tmuxCheck?.fix).not.toContain("brew install");
  });

  // #4028 review X-F1b: exit 127 alone isn't proof tmux is missing. The loader exits 127 for an installed tmux whose shared
  // library is missing, and that detail is what the person needs.
  it.each([
    ["the loader's missing library (exit 127)", "Command failed: tmux -V\ntmux: error while loading shared libraries: libevent_core-2.1.so.7: cannot open shared object file: No such file or directory", "fail", /^tmux's version check couldn't be completed \([\s\S]*libevent_core-2\.1\.so\.7/],
    ["the shell's own not-found (exit 127)", "Command failed: tmux -V\nbash: line 1: tmux: command not found", "fail", /^tmux not found\.$/],
  ])("tmux -V failing with %s", (_label, message, status, expected) => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "tmux -V") throw Object.assign(new Error(message), { status: 127 });
        return "";
      },
    });
    const tmuxCheck = runDoctorChecks(deps).checks.find((c) => c.name === "tmux");
    expect(tmuxCheck?.status).toBe(status);
    expect(tmuxCheck?.message).toMatch(expected);
  });

  it("tmux version check failing some other way (exit 1, no not-found) -> couldn't complete, not 'not found'", () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "tmux -V") throw Object.assign(new Error("Command failed: tmux -V\nprotocol version mismatch"), { status: 1 });
        return "";
      },
    });
    const { checks } = runDoctorChecks(deps);
    const tmuxCheck = checks.find((c) => c.name === "tmux");
    expect(tmuxCheck?.status).toBe("fail");
    expect(tmuxCheck?.message).toMatch(/^tmux's version check couldn't be completed \(Command failed: tmux -V/);
    expect(tmuxCheck?.message).not.toContain("not found");
  });

  it("tmux mouse check is omitted on non-macOS hosts", () => {
    const deps = makeDeps({
      platform: "linux",
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "cmux capabilities --json") return '{"capabilities":["surface.focus"]}\n';
        if (cmd === "cmux --help") return "cmux help\n";
        return "";
      },
    });
    const { checks } = runDoctorChecks(deps);
    expect(checks.find((c) => c.name === "tmux_mouse")).toBeUndefined();
  });

  it("cmux_shell pass when shell capabilities work", () => {
    const deps = makeDeps();
    const { checks } = runDoctorChecks(deps);
    const cmuxShell = checks.find((c) => c.name === "cmux_shell");
    expect(cmuxShell?.status).toBe("pass");
  });

  it.each(["settings", "default"])("cmux_shell warn when shell cmux installed but control unavailable (%s)", (source) => {
    const deps = makeDeps({
      readFile: (filePath: string) => filePath === CMUX_SETTINGS_PATH && source === "settings"
        ? '{"automation":{"socketControlMode":"cmuxOnly"}}' : null,
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "cmux capabilities --json") {
          throw new Error("Failed to connect to socket at /tmp/cmux.sock");
        }
        if (cmd === "cmux --help") return "cmux help\n";
        return "";
      },
    });
    const { checks } = runDoctorChecks(deps);
    const cmuxShell = checks.find((c) => c.name === "cmux_shell");
    expect(cmuxShell?.status).toBe("warn");
    expect(cmuxShell?.message).toContain("control unavailable");
    expect(cmuxShell?.fix).toContain("cmuxOnly");
    expect(cmuxShell?.fix).toContain("socketControlMode");
    expect(cmuxShell?.fix).toContain("cmux Settings > Automation");
    expect(cmuxShell?.fix).toContain("Automation mode");
    expect(cmuxShell?.fix).toContain("cmux.json");
    expect(cmuxShell?.fix).toContain("settings.json");
    expect(cmuxShell?.fix).toContain("reloads saved settings automatically");
    expect(cmuxShell?.fix).not.toContain("rig setup");
    expect(cmuxShell?.fix).not.toContain("rig daemon start");
    if (source === "default") {
      expect(cmuxShell?.fix).toContain("~/.config/cmux/settings.json doesn't set automation.socketControlMode");
      expect(cmuxShell?.fix).toContain("this check assumes cmux's default 'cmuxOnly'");
      expect(cmuxShell?.fix).toContain("it doesn't read ~/.config/cmux/cmux.json");
      expect(cmuxShell?.fix).not.toContain("cmux is still using");
    }
  });

  it("cmux_shell warn when cmux missing", () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        throw new Error("command not found: cmux");
      },
    });
    const { checks } = runDoctorChecks(deps);
    const cmuxShell = checks.find((c) => c.name === "cmux_shell");
    expect(cmuxShell?.status).toBe("warn");
    expect(cmuxShell?.message).toContain("not found");
  });

  it("shell cmux pass + daemon cmux unavailable -> cmux_daemon warn with mismatch guidance", async () => {
    const deps = makeDeps({
      fetch: async (url: string) => {
        if (url.includes("/healthz")) return { ok: true } as Response;
        if (url.includes("/adapters/cmux/status")) return { ok: true, json: async () => ({ available: false }) } as Response;
        return { ok: true } as Response;
      },
      checkPort: async () => false, // port in use = daemon running
    });
    const { checks, asyncChecks } = runDoctorChecks(deps);
    const resolved = await Promise.all(asyncChecks ?? []);
    const allChecks = [...checks, ...resolved];

    const cmuxShell = allChecks.find((c) => c.name === "cmux_shell");
    expect(cmuxShell?.status).toBe("pass");

    const cmuxDaemon = allChecks.find((c) => c.name === "cmux_daemon");
    expect(cmuxDaemon).toBeDefined();
    expect(cmuxDaemon?.status).toBe("warn");
    expect(cmuxDaemon?.message).toContain("daemon cannot control");
    expect(cmuxDaemon?.fix).toContain("rig doctor");
    expect(cmuxDaemon?.fix).not.toContain("rig daemon start");
    expect(cmuxDaemon?.fix).not.toContain("rig setup");
  });

  it("shell cmux pass + restrictive macOS socket control + daemon cmux unavailable -> cmux_daemon points at socket control mode", async () => {
    const deps = makeDeps({
      readFile: (filePath: string) => filePath === CMUX_SETTINGS_PATH ? "{\n  \"automation\": {\n    \"socketControlMode\": \"cmuxOnly\"\n  }\n}\n" : null,
      fetch: async (url: string) => {
        if (url.includes("/healthz")) return { ok: true } as Response;
        if (url.includes("/adapters/cmux/status")) return { ok: true, json: async () => ({ available: false }) } as Response;
        return { ok: true } as Response;
      },
      checkPort: async () => false,
    });

    const { checks, asyncChecks } = runDoctorChecks(deps);
    const resolved = await Promise.all(asyncChecks ?? []);
    const allChecks = [...checks, ...resolved];

    const cmuxDaemon = allChecks.find((c) => c.name === "cmux_daemon");
    expect(cmuxDaemon).toBeDefined();
    expect(cmuxDaemon?.status).toBe("warn");
    expect(cmuxDaemon?.reason).toContain("socketControlMode");
    expect(cmuxDaemon?.reason).toContain("cmuxOnly");
    expect(cmuxDaemon?.fix).toContain("cmux Settings > Automation");
    expect(cmuxDaemon?.fix).toContain("Automation mode");
    expect(cmuxDaemon?.fix).toContain("cmux.json");
    expect(cmuxDaemon?.fix).toContain("settings.json");
    expect(cmuxDaemon?.fix).toContain("reloads saved settings automatically");
    expect(cmuxDaemon?.fix).toContain("rig doctor");
    expect(cmuxDaemon?.fix).not.toContain("rig setup");
    expect(cmuxDaemon?.fix).not.toContain("rig daemon start");
    expect(cmuxDaemon?.fix).toContain("automation");
  });

  it("shell cmux pass + implicit default cmuxOnly + daemon cmux unavailable -> cmux_daemon discloses the check's limited read", async () => {
    const deps = makeDeps({
      readFile: (filePath: string) => filePath === CMUX_SETTINGS_PATH ? null : null,
      fetch: async (url: string) => {
        if (url.includes("/healthz")) return { ok: true } as Response;
        if (url.includes("/adapters/cmux/status")) return { ok: true, json: async () => ({ available: false }) } as Response;
        return { ok: true } as Response;
      },
      checkPort: async () => false,
    });

    const { checks, asyncChecks } = runDoctorChecks(deps);
    const resolved = await Promise.all(asyncChecks ?? []);
    const allChecks = [...checks, ...resolved];

    const cmuxDaemon = allChecks.find((c) => c.name === "cmux_daemon");
    expect(cmuxDaemon?.status).toBe("warn");
    expect(cmuxDaemon?.reason).toContain("default");
    expect(cmuxDaemon?.reason).toContain("cmuxOnly");
    expect(cmuxDaemon?.reason).not.toContain("is 'cmuxOnly' in");
    expect(cmuxDaemon?.reason).toContain("~/.config/cmux/settings.json doesn't set automation.socketControlMode");
    expect(cmuxDaemon?.reason).toContain("this check assumes cmux's default 'cmuxOnly'");
    expect(cmuxDaemon?.reason).toContain("it doesn't read ~/.config/cmux/cmux.json");
    expect(cmuxDaemon?.reason).not.toContain("cmux is still using");
    expect(cmuxDaemon?.fix).toContain("cmux Settings > Automation");
    expect(cmuxDaemon?.fix).not.toContain("rig setup");
    expect(cmuxDaemon?.fix).not.toContain("rig daemon start");
  });

  it("shell cmux pass + unreadable cmux settings -> cmux_daemon warns about parse failure", async () => {
    const deps = makeDeps({
      readFile: (filePath: string) => filePath === CMUX_SETTINGS_PATH ? "{\n  invalid\n" : null,
      fetch: async (url: string) => {
        if (url.includes("/healthz")) return { ok: true } as Response;
        if (url.includes("/adapters/cmux/status")) return { ok: true, json: async () => ({ available: false }) } as Response;
        return { ok: true } as Response;
      },
      checkPort: async () => false,
    });

    const { checks, asyncChecks } = runDoctorChecks(deps);
    const resolved = await Promise.all(asyncChecks ?? []);
    const allChecks = [...checks, ...resolved];

    const cmuxDaemon = allChecks.find((c) => c.name === "cmux_daemon");
    expect(cmuxDaemon?.status).toBe("warn");
    expect(cmuxDaemon?.reason).toContain("unreadable");
    expect(cmuxDaemon?.fix).toContain("Repair JSON");
    expect(cmuxDaemon?.fix).toContain("~/.config/cmux/settings.json");
    expect(cmuxDaemon?.fix).toContain("cmux.json");
    expect(cmuxDaemon?.fix).toContain("rig doctor");
    expect(cmuxDaemon?.fix).not.toContain("rig setup");
    expect(cmuxDaemon?.fix).not.toContain("remove it");
    expect(cmuxDaemon?.fix).not.toContain("rig daemon start");
  });

  it("shell cmux pass + compatible password mode + daemon cmux unavailable -> falls back to generic daemon warning", async () => {
    const deps = makeDeps({
      readFile: (filePath: string) => filePath === CMUX_SETTINGS_PATH ? "{\n  \"automation\": {\n    \"socketControlMode\": \"password\"\n  }\n}\n" : null,
      fetch: async (url: string) => {
        if (url.includes("/healthz")) return { ok: true } as Response;
        if (url.includes("/adapters/cmux/status")) return { ok: true, json: async () => ({ available: false }) } as Response;
        return { ok: true } as Response;
      },
      checkPort: async () => false,
    });

    const { checks, asyncChecks } = runDoctorChecks(deps);
    const resolved = await Promise.all(asyncChecks ?? []);
    const allChecks = [...checks, ...resolved];

    const cmuxDaemon = allChecks.find((c) => c.name === "cmux_daemon");
    expect(cmuxDaemon?.status).toBe("warn");
    expect(cmuxDaemon?.reason).toContain("probe failed in the daemon");
    expect(cmuxDaemon?.fix).toContain("rig daemon logs");
    expect(cmuxDaemon?.fix).toContain("rig doctor");
    expect(cmuxDaemon?.fix).not.toContain("rig daemon start");
    expect(cmuxDaemon?.reason).not.toContain("socketControlMode");
  });

  it("daemon not running -> cmux_daemon skipped and does not make doctor unhealthy", async () => {
    const deps = makeDeps({
      checkPort: async () => true,
      fetch: async () => { throw new Error("ECONNREFUSED"); },
    });
    const { checks, asyncChecks } = runDoctorChecks(deps);
    const resolved = await Promise.all(asyncChecks ?? []);
    const allChecks = [...checks, ...resolved];

    const cmuxDaemon = allChecks.find((c) => c.name === "cmux_daemon");
    expect(cmuxDaemon).toBeDefined();
    expect(cmuxDaemon?.status).toBe("skipped");
    expect(cmuxDaemon?.message).toContain("not reachable");

    const healthy = allChecks.every((c) => c.status !== "fail");
    expect(healthy).toBe(true);
  });

  it("daemon cmux available -> cmux_daemon pass", async () => {
    const deps = makeDeps({
      fetch: async (url: string) => {
        if (url.includes("/healthz")) return { ok: true } as Response;
        if (url.includes("/adapters/cmux/status")) return { ok: true, json: async () => ({ available: true }) } as Response;
        return { ok: true } as Response;
      },
      checkPort: async () => false, // port in use = daemon running
    });
    const { checks, asyncChecks } = runDoctorChecks(deps);
    const resolved = await Promise.all(asyncChecks ?? []);
    const allChecks = [...checks, ...resolved];

    const cmuxDaemon = allChecks.find((c) => c.name === "cmux_daemon");
    expect(cmuxDaemon).toBeDefined();
    expect(cmuxDaemon?.status).toBe("pass");
  });

  it("shell cmux missing -> no cmux_daemon check (no misleading signal)", async () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        throw new Error("command not found: cmux");
      },
      checkPort: async () => false, // daemon running
      fetch: async (url: string) => {
        if (url.includes("/healthz")) return { ok: true } as Response;
        if (url.includes("/adapters/cmux/status")) return { ok: true, json: async () => ({ available: false }) } as Response;
        return { ok: true } as Response;
      },
    });
    const { checks, asyncChecks } = runDoctorChecks(deps);
    const resolved = await Promise.all(asyncChecks ?? []);
    const allChecks = [...checks, ...resolved];

    const cmuxDaemon = allChecks.find((c) => c.name === "cmux_daemon");
    expect(cmuxDaemon).toBeUndefined();
  });

  it.each([
    ["v20.20.2", "fail"],
    ["v22.22.1", "pass"],
    ["v23.11.1", "fail"],
    ["v24.21.0", "pass"],
    ["v25.8.0", "fail"],
    ["v26.1.0", "warn"],
  ] as const)("Node %s → node_version %s", (version, status) => {
    const saved = process.version;
    Object.defineProperty(process, "version", { value: version, writable: true });
    try {
      const { checks } = runDoctorChecks(makeDeps());
      const nodeCheck = checks.find((c) => c.name === "node_version");
      expect(nodeCheck?.status).toBe(status);
      if (status !== "pass") expect(nodeCheck?.message).toContain(status === "warn" ? "untested" : "not supported");
      if (status === "fail") expect(nodeCheck?.fix).toContain("Node 22 or 24");
    } finally {
      Object.defineProperty(process, "version", { value: saved, writable: true });
    }
  });

  it("Node version check passes on current Node", () => {
    const deps = makeDeps();
    const { checks } = runDoctorChecks(deps);
    const nodeCheck = checks.find((c) => c.name === "node_version");
    expect(nodeCheck?.status).toBe("pass");
  });

  it.each(["OPENRIG_HOME", "RIGGED_HOME"])("checks the real %s and transcripts beside an outside database", (homeKey) => {
    const home = "/tmp/doctor-home";
    const transcripts = "/tmp/separate-database/transcripts";
    const checked: string[] = [];
    const deps = makeDeps({
      env: { [homeKey]: home },
      configStore: { resolve: () => ({ ...defaultConfig,
        db: { path: "/tmp/separate-database/openrig.sqlite" },
        transcripts: { enabled: true, path: transcripts },
      }) },
      checkWritable: (dir) => { checked.push(dir); if (dir === transcripts) throw new Error("permission denied"); },
    });
    const result = runDoctorChecks(deps).checks.find(check => check.name === "writable_home");
    expect(checked).toContain(home);
    expect(checked).toContain(transcripts);
    expect(result).toMatchObject({ status: "fail", message: expect.stringContaining(`${transcripts} (Transcript directory)`) });
  });

  it("does not check an unwritable transcript folder when capture is disabled", () => {
    const home = "/tmp/doctor-home";
    const database = "/tmp/separate-database";
    const transcripts = `${database}/transcripts`;
    const created: string[] = [];
    const checked: string[] = [];
    const result = runDoctorChecks(makeDeps({
      env: { OPENRIG_HOME: home },
      configStore: { resolve: () => ({ ...defaultConfig,
        db: { path: `${database}/openrig.sqlite` },
        transcripts: { enabled: false, path: transcripts },
      }) },
      mkdirp: (dir) => { created.push(dir); },
      checkWritable: (dir) => { checked.push(dir); if (dir === transcripts) throw new Error("permission denied"); },
    })).checks.find(check => check.name === "writable_home");
    expect(result).toMatchObject({ status: "pass", message: "Writable state paths verified." });
    expect(created).toEqual([home, database]);
    expect(checked).toEqual([home, database]);
  });

  it("reports an unwritable real home even when the separate database folder is writable", () => {
    const home = "/tmp/doctor-real-home";
    const result = runDoctorChecks(makeDeps({
      env: { OPENRIG_HOME: home },
      checkWritable: (dir) => { if (dir === home) throw new Error("permission denied"); },
    })).checks.find(check => check.name === "writable_home");
    expect(result).toMatchObject({ status: "fail", message: expect.stringContaining(`${home} (OpenRig home)`) });
  });

  it("writable_home missing -> fail with guidance", () => {
    const deps = makeDeps({
      checkWritable: () => {
        throw new Error("permission denied");
      },
    });
    const { checks } = runDoctorChecks(deps);
    const writableCheck = checks.find((c) => c.name === "writable_home");
    expect(writableCheck?.status).toBe("fail");
    expect(writableCheck?.message).toContain("Cannot write");
    expect(writableCheck?.fix).toContain("permissions");
  });

  it("port available -> pass", async () => {
    const deps = makeDeps({ checkPort: async () => true });
    const { portCheck } = runDoctorChecks(deps);
    const result = await portCheck;
    expect(result.status).toBe("pass");
  });

  it("port blocked by non-daemon process -> fail with guidance", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => { throw new Error("refused"); }) as unknown as typeof fetch;
    try {
      const deps = makeDeps({ checkPort: async () => false });
      const { portCheck } = runDoctorChecks(deps);
      const result = await portCheck;
      expect(result.status).toBe("fail");
      expect(result.reason).toContain("port");
      expect(result.fix).toContain("7433");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // The listener's OS user is what /healthz reports (pid and euid): its own report, compared with the caller's.
  const healthz = (body?: Record<string, unknown>) => async () => ({ ok: true, ...(body ? { json: async () => body } : {}) });

  it("reports daemon listener evidence from the port check's existing health response", async () => {
    const json = vi.fn(async () => ({
      pid: 4242, euid: 1001,
      bind: { mode: "default", hosts: ["127.0.0.1", "192.0.2.12"], tailscaleDetected: true },
      listeners: [{ address: "127.0.0.1", port: 7433 }, { address: "192.0.2.12", port: 7433 }],
    }));
    const fetch = vi.fn(async (url: string) => ({ ok: url.endsWith("/healthz"), json }));
    const deps = makeDeps({ callerUid: 1001, checkPort: async () => false, fetch, exec: cmd => {
      if (cmd.startsWith("cmux ")) throw new Error("unavailable in fixture");
      return cmd === "tmux -V" ? "tmux 3.4" : "";
    } });
    const checks = await Promise.all(runDoctorChecks(deps).asyncChecks);
    expect(checks.find(check => check.name === "daemon_listeners")).toMatchObject({
      status: "pass",
      message: expect.stringContaining("Daemon-reported listeners: 127.0.0.1:7433, 192.0.2.12:7433"),
    });
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/healthz"))).toHaveLength(1);
    expect(json).toHaveBeenCalledTimes(1);
  });

  describe("daemon_exposure: a public listener, from the health response the port check already read", () => {
    const nic = (address: string, internal = false) =>
      ({ address, family: "IPv4", internal, netmask: "", mac: "00:00:00:00:00:00", cidr: null }) as NetworkInterfaceInfo;
    const interfaces = { lo0: [nic("127.0.0.1", true)], en0: [nic("192.168.1.20")], eth1: [nic("203.0.113.7")] };
    const listeners = (...addresses: string[]) => ({ listeners: addresses.map(address => ({ address, port: 7433 })) });

    async function exposureCheck(body: Record<string, unknown>, overrides: Partial<DoctorDeps> = {}) {
      const fetch = vi.fn(async (url: string) => ({ ok: url.endsWith("/healthz"), json: async () => ({ pid: 4242, euid: 1001, ...body }) }));
      const deps = makeDeps({ callerUid: 1001, checkPort: async () => false, fetch, networkInterfaces: () => interfaces, exec: cmd => {
        if (cmd.startsWith("cmux ")) throw new Error("unavailable in fixture");
        return cmd === "tmux -V" ? "tmux 3.4" : "";
      }, ...overrides });
      const checks = await Promise.all(runDoctorChecks(deps).asyncChecks);
      expect(fetch.mock.calls.filter(([url]) => url.endsWith("/healthz"))).toHaveLength(1);
      return checks.find(check => check.name === "daemon_exposure");
    }

    it("passes for loopback only, and the pass says forwarding is unknown", async () => {
      const check = await exposureCheck(listeners("127.0.0.1"));
      expect(check).toMatchObject({ status: "pass", message: expect.stringContaining("No public listener: 127.0.0.1:7433.") });
      expect(check?.message).toContain("forwarded traffic arrives from loopback and looks local");
    });

    it("passes for loopback and tailnet", async () => {
      expect(await exposureCheck(listeners("127.0.0.1", "100.101.102.103"))).toMatchObject({ status: "pass" });
    });

    it("warns for an explicit public listener, naming it and the fix", async () => {
      const check = await exposureCheck(listeners("203.0.113.7"));
      expect(check).toMatchObject({ status: "warn", message: expect.stringContaining("The daemon is listening on 203.0.113.7:7433, a public address.") });
      expect(check?.fix).toContain("rig config reset daemon.host");
    });

    it("warns for 0.0.0.0 that opens a public interface on this machine, listing the interfaces", async () => {
      const check = await exposureCheck(listeners("0.0.0.0"));
      expect(check).toMatchObject({ status: "warn" });
      expect(check?.message).toContain("on this machine that includes 192.168.1.20 (local network), 203.0.113.7 (public)");
    });

    it("is skipped when /healthz reports no listeners", async () => {
      expect(await exposureCheck({ bind: { mode: "default", hosts: ["127.0.0.1"], tailscaleDetected: false } }))
        .toMatchObject({ status: "skipped", message: expect.stringContaining("Exposure unknown") });
    });

    it("doesn't read this machine's interfaces as another machine's: a remote wildcard says it can't tell", async () => {
      const remote = { ...defaultConfig, daemon: { port: 7433, host: "198.51.100.9" } };
      const check = await exposureCheck(listeners("0.0.0.0"), { configStore: { resolve: () => remote } as DoctorDeps["configStore"] });
      expect(check).toMatchObject({ status: "warn" });
      expect(check?.message).toContain("every interface of the daemon's machine (which addresses that opens can't be read from here");
      expect(check?.message).not.toContain("203.0.113.7");
    });
  });

  it("port in use by your own OpenRig daemon -> pass, naming the endpoint, the home and its pid", async () => {
    const deps = makeDeps({ checkPort: async () => false, callerUid: 1002, env: { OPENRIG_HOME: "/home/me/.openrig" },
      fetch: healthz({ ok: true, pid: 4242, euid: 1002 }) });
    const result = await runDoctorChecks(deps).portCheck;
    expect(result.status).toBe("pass");
    expect(result.message).toContain("your OpenRig daemon");
    expect(result.message).toContain("the endpoint reports euid 1002, pid 4242");
    expect(result.message).toContain("http://127.0.0.1:7433");
    expect(result.message).toContain("/home/me/.openrig");
  });

  // A warning, not a failure: a share set up through config alone can't be told from the first-user accident, and it must
  // keep working. The person still reads whose daemon it is and both ways on.
  it("port served by another OS user's OpenRig daemon -> warn, naming both users as reported and how to run your own", async () => {
    const deps = makeDeps({ checkPort: async () => false, callerUid: 1002, env: { OPENRIG_HOME: "/home/video075/.openrig" },
      fetch: healthz({ ok: true, pid: 1116629, euid: 1001 }) });
    const result = await runDoctorChecks(deps).portCheck;
    expect(result.status).toBe("warn");
    expect(result.message).toContain("another OS user");
    expect(result.message).toContain("the endpoint reports euid 1001, pid 1116629; your euid is 1002");
    expect(result.message).toContain("/home/video075/.openrig");
    expect(result.reason).toContain("self-report");
    expect(result.fix).toContain("rig config set daemon.port");
    expect(result.fix).toContain("rig daemon start");
    expect(result.fix).toContain("OPENRIG_URL");
  });

  it.each([
    ["reports no OS user", { ok: true, pid: 77 }, 1002],
    ["answers without a JSON body", undefined, 1002],
    ["is checked where this platform has no effective user id", { ok: true, pid: 77, euid: 1001 }, null],
  ])("an OpenRig daemon that %s -> warn, owner unknown", async (_label, body, callerUid) => {
    const deps = makeDeps({ checkPort: async () => false, callerUid: callerUid as number | null, fetch: healthz(body) });
    const result = await runDoctorChecks(deps).portCheck;
    expect(result.status).toBe("warn");
    expect(result.message).toContain("OS user is unknown");
    expect(result.fix).toContain("rig config set daemon.port");
  });

  it("keeps passing when OPENRIG_URL selects that endpoint on purpose, and says whose daemon it is", async () => {
    const deps = makeDeps({ checkPort: async () => false, callerUid: 1002, env: { OPENRIG_URL: "http://127.0.0.1:7433/" },
      fetch: healthz({ ok: true, pid: 1116629, euid: 1001 }) });
    const result = await runDoctorChecks(deps).portCheck;
    expect(result.status).toBe("pass");
    expect(result.message).toContain("OPENRIG_URL");
    expect(result.message).toContain("the endpoint reports euid 1001, pid 1116629; your euid is 1002");
  });

  it("takes OPENRIG_URL's localhost as the configured 127.0.0.1 endpoint", async () => {
    const deps = makeDeps({ checkPort: async () => false, callerUid: 1002, env: { OPENRIG_URL: "http://localhost:7433" },
      fetch: healthz({ ok: true, pid: 1116629, euid: 1001 }) });
    const result = await runDoctorChecks(deps).portCheck;
    expect(result.status).toBe("pass");
    expect(result.message).toContain("OPENRIG_URL");
  });

  // A listener that sends an OK header and never finishes its body must not hold doctor, or setup, before anything prints.
  it("settles a /healthz body that never finishes as owner unknown within its bound, and releases the request", async () => {
    const signals: AbortSignal[] = [];
    const deps = makeDeps({ checkPort: async () => false, callerUid: 1002, ownerReportTimeoutMs: 50,
      fetch: async (url: string, init?: { signal?: AbortSignal }) => {
        // This owner-body cell measures the two health probes; status has its own deadline cells below.
        if (init?.signal && url.endsWith("/healthz")) signals.push(init.signal);
        return { ok: true, json: () => new Promise<unknown>(() => {}) };
      } });
    const started = Date.now();
    const result = await runDoctorChecks(deps).portCheck;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.status).toBe("warn");
    expect(result.message).toContain("OS user is unknown");
    expect(result.reason).toContain("didn't finish");
    expect(signals).toHaveLength(2);
    expect(signals.every(signal => signal.aborted)).toBe(true);
  });

  it("settles a real listener's held /healthz body the same way, through the real fetch", async () => {
    const { createServer } = await import("node:http");
    const server = createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.write('{"ok":true,'); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const deps = makeDeps({ checkPort: async () => false, callerUid: 1002, ownerReportTimeoutMs: 100,
        configStore: { resolve: () => ({ ...defaultConfig, daemon: { port, host: "127.0.0.1" } }) } as DoctorDeps["configStore"] });
      delete deps.fetch;
      const result = await runDoctorChecks(deps).portCheck;
      expect(result.status).toBe("warn");
      expect(result.reason).toContain("didn't finish");
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it("bounds a real listener that never sends health response headers", async () => {
    const { createServer } = await import("node:http");
    const server = createServer(() => {});
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const deps = makeDeps({ checkPort: async () => false, ownerReportTimeoutMs: 100,
        configStore: { resolve: () => ({ ...defaultConfig, daemon: { port, host: "127.0.0.1" } }) } as DoctorDeps["configStore"] });
      delete deps.fetch;
      const checks = runDoctorChecks(deps);
      const result = await checks.portCheck;
      expect(result.status).toBe("warn");
      expect(result.message).toContain("unknown listener");
      expect(result.reason).toContain("headers did not arrive");
      const all = await Promise.all(checks.asyncChecks);
      expect(all.find(check => check.name === "cmux_daemon")?.status).toBe("skipped");
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe("rig doctor", () => {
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

  it("--json produces structured output", async () => {
    const deps = makeDeps();
    const program = new Command();
    program.addCommand(doctorCommand(deps));

    const { logs } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "doctor", "--json"]),
    );

    const parsed = JSON.parse(logs.join("\n"));
    expect(parsed.healthy).toBe(true);
    expect(Array.isArray(parsed.checks)).toBe(true);
    expect(parsed.checks.length).toBeGreaterThan(0);
  });

  it("--json stays healthy when cmux is only a warning", async () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "cmux capabilities --json") {
          throw new Error("Failed to connect to socket at /tmp/cmux.sock");
        }
        if (cmd === "cmux --help") return "cmux help\n";
        return "";
      },
    });
    const program = new Command();
    program.addCommand(doctorCommand(deps));

    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "doctor", "--json"]),
    );

    const parsed = JSON.parse(logs.join("\n"));
    const cmuxShellCheck = parsed.checks.find((check: { name: string }) => check.name === "cmux_shell");
    expect(parsed.healthy).toBe(true);
    expect(cmuxShellCheck.status).toBe("warn");
    expect(exitCode).toBeUndefined();
  });

  it("--json exits non-zero when writable state paths fail", async () => {
    const deps = makeDeps({
      checkWritable: () => {
        throw new Error("permission denied");
      },
    });
    const program = new Command();
    program.addCommand(doctorCommand(deps));

    const { logs, exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "doctor", "--json"]),
    );

    const parsed = JSON.parse(logs.join("\n"));
    const writableCheck = parsed.checks.find((check: { name: string }) => check.name === "writable_home");
    expect(parsed.healthy).toBe(false);
    expect(writableCheck.status).toBe("fail");
    expect(exitCode).toBe(1);
  });

  it("--json surfaces cmux_daemon pass when daemon cmux is available", async () => {
    const deps = makeDeps({
      fetch: async (url: string) => {
        if (url.includes("/healthz")) return { ok: true } as Response;
        if (url.includes("/adapters/cmux/status")) return { ok: true, json: async () => ({ available: true }) } as Response;
        return { ok: true } as Response;
      },
    });
    const program = new Command();
    program.addCommand(doctorCommand(deps));

    const { logs } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "doctor", "--json"]),
    );

    const parsed = JSON.parse(logs.join("\n"));
    const cmuxDaemon = parsed.checks.find((check: { name: string }) => check.name === "cmux_daemon");
    expect(cmuxDaemon).toBeDefined();
    expect(cmuxDaemon.status).toBe("pass");
  });

  it("--json surfaces cmux_daemon warn when shell cmux works but daemon cannot control", async () => {
    const deps = makeDeps({
      fetch: async (url: string) => {
        if (url.includes("/healthz")) return { ok: true } as Response;
        if (url.includes("/adapters/cmux/status")) return { ok: true, json: async () => ({ available: false }) } as Response;
        return { ok: true } as Response;
      },
    });
    const program = new Command();
    program.addCommand(doctorCommand(deps));

    const { logs } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "doctor", "--json"]),
    );

    const parsed = JSON.parse(logs.join("\n"));
    const cmuxDaemon = parsed.checks.find((check: { name: string }) => check.name === "cmux_daemon");
    expect(cmuxDaemon).toBeDefined();
    expect(cmuxDaemon.status).toBe("warn");
    expect(parsed.healthy).toBe(true); // warn does not make doctor unhealthy
  });

  it("wired via createProgram", async () => {
    const program = createProgram();
    const doctorCmd = program.commands.find((c) => c.name() === "doctor");
    expect(doctorCmd).toBeDefined();
  });

  // ===================================================================
  // SLICE-05 item-4 (D4b) — doctor hardcoded-target RED.
  // runDoctorChecks probes 127.0.0.1:DEFAULT_PORT(7433) for port/health/cmux and
  // consults configStore.resolve() ONLY for writable paths — so a healthy daemon
  // on a NON-default configured port is invisible to these checks (deterministic
  // false-negative). RED pins that the checks TARGET the configured daemon port;
  // default-port config is preserved.
  // ===================================================================
  it("Slice-05 D4b RED: doctor port/health/cmux must target the CONFIGURED host+port, not hardcoded 127.0.0.1:7433", async () => {
    const checkPortArgs: unknown[] = [];
    const fetchUrls: string[] = [];
    const deps = makeDeps({
      configStore: { resolve: () => ({ ...defaultConfig, daemon: { port: 8999, host: "10.0.0.5" } }) },
      // Widened test double (test-only): capture ALL args so we can prove the configured
      // HOST is passed, not only the port. Cast to the current (port)-only dep type.
      checkPort: ((...args: unknown[]) => {
        checkPortArgs.push(...args);
        return Promise.resolve(false); // in use = a daemon is there
      }) as unknown as (port: number) => Promise<boolean>,
      fetch: async (url: string) => {
        fetchUrls.push(url);
        return { ok: true, json: async () => ({ available: true }) } as unknown as { ok: boolean };
      },
    });
    const { portCheck, asyncChecks } = runDoctorChecks(deps);
    await portCheck;
    await Promise.all(asyncChecks ?? []);
    // checkPort must receive BOTH the configured port AND the configured host.
    expect(checkPortArgs).toContain(8999); // <-- RED: currently 7433
    expect(checkPortArgs).toContain("10.0.0.5"); // <-- RED: host is never passed to checkPort today
    // fetch must hit the configured host:port for BOTH healthz and cmux status.
    expect(fetchUrls.some((u) => u.includes("http://10.0.0.5:8999/healthz"))).toBe(true); // <-- RED
    expect(fetchUrls.some((u) => u.includes("http://10.0.0.5:8999/api/adapters/cmux/status"))).toBe(true); // <-- RED
    // and NO hardcoded default target anywhere.
    expect(fetchUrls.some((u) => u.includes("127.0.0.1:7433"))).toBe(false); // <-- RED
  });

  it("Slice-05 D4b preserve (GREEN): default-port config still targets 7433", async () => {
    const portArgs: number[] = [];
    const deps = makeDeps({ checkPort: async (port: number) => { portArgs.push(port); return true; } });
    const { portCheck } = runDoctorChecks(deps);
    await portCheck;
    expect(portArgs).toContain(7433);
  });
});


describe("doctor JSON HTTP deadlines", () => {
  it.each(["cmux headers", "cmux body", "healthy"] as const)("returns an honest diagnostic when a real listener holds %s", async (held) => {
    const { createServer } = await import("node:http");
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url!);
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, pid: 4242, euid: 1002 }));
      } else if (held === "healthy") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ available: true }));
      } else if (held === "cmux body") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"available":');
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const priorExitCode = process.exitCode;
    const program = new Command();
    program.addCommand(doctorCommand(makeDeps({ checkPort: async () => false, callerUid: 1002,
      ownerReportTimeoutMs: 100, fetch: (url, init) => globalThis.fetch(url, init),
      configStore: { resolve: () => ({ ...defaultConfig, daemon: { host: "127.0.0.1", port } }) },
    })));
    const task = program.parseAsync(["node", "rig", "doctor", "--json"]);
    let observationTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([task.then(() => "settled"), new Promise<string>(resolve => {
        observationTimer = setTimeout(() => resolve("still-waiting"), 1500);
      })]);
      expect(["darwin", "linux"]).toContain(process.platform);
      expect(requests).toContain("/healthz");
      expect(requests).toContain("/api/adapters/cmux/status");
      console.info("[doctor HTTP deadline]", JSON.stringify({ platform: process.platform, held, requests, outcome }));
      expect(outcome).toBe("settled");
      const result = JSON.parse(String(log.mock.calls.at(-1)![0]));
      const portCheck = result.checks.find((c: { name: string }) => c.name === "port");
      const cmux = result.checks.find((c: { name: string }) => c.name === "cmux_daemon");
      expect(portCheck.status).toBe("pass");
      expect(cmux.status).toBe(held === "healthy" ? "pass" : "warn");
    } finally {
      clearTimeout(observationTimer);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await Promise.allSettled([task]);
      log.mockRestore(); process.exitCode = priorExitCode;
      expect(server.listening).toBe(false);
    }
  });
});


describe("doctor --spec topology HTTP deadlines", () => {
  it.each(["rig headers", "rig body", "nodes headers", "nodes body", "healthy"] as const)(
    "returns unknown or measured conformance when the topology listener is %s", async held => {
    const { createServer } = await import("node:http");
    const requests: string[] = [];
    const heldPath = held.startsWith("rig") ? "/api/rigs" : "/api/rigs/rig-id/nodes";
    const server = createServer((req, res) => {
      requests.push(req.url!);
      if (held !== "healthy" && req.url === heldPath) {
        if (held.endsWith("body")) { res.writeHead(200, { "content-type": "application/json" }); res.write("["); }
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/healthz" ? { ok: true, pid: 4242, euid: 1002 }
        : req.url === "/api/rigs" ? [{ id: "rig-id", name: "fixture" }]
        : req.url === "/api/rigs/rig-id/nodes" ? [{ logicalId: "dev.worker" }] : { available: true }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    vi.stubEnv("OPENRIG_TRANSPORT_LOCAL_USER_GUARD", "true");
    vi.stubEnv("OPENRIG_URL", ""); vi.stubEnv("RIGGED_URL", "");
    const ownerProbe = vi.fn(async () => ({ state: "unknown" as const, reason: "fixture-unconfirmed" }));
    const ownerClient = new DaemonClient(base, { ownerProbe });
    const specPath = "/fixture/rig.yaml";
    const spec = 'version: "0.2"\nname: fixture\npods:\n  - id: dev\n    label: Development\n    members:\n      - id: worker\n';
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const priorExitCode = process.exitCode;
    const program = new Command().addCommand(doctorCommand(makeDeps({ callerUid: 1002,
      checkPort: async () => false, specPath, readFile: path => path === specPath ? spec : null,
      configStore: { resolve: () => ({ ...defaultConfig, daemon: { host: "127.0.0.1", port } }) },
      fetch: (url, init) => globalThis.fetch(url, init),
      fetchLiveSpecNodes: name => readLiveSpecNodes(base, name, ownerClient),
    })));
    const task = program.parseAsync(["node", "rig", "doctor", "--json", "--spec", specPath]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([task.then(() => "settled"), new Promise<string>(resolve => {
        timer = setTimeout(() => resolve("still-waiting"), 4500);
      })]);
      expect(["darwin", "linux"]).toContain(process.platform);
      expect(requests).toContain(held === "healthy" ? "/api/rigs/rig-id/nodes" : heldPath);
      expect(ownerProbe).toHaveBeenCalled();
      console.info("[doctor spec HTTP deadline]", JSON.stringify({ platform: process.platform, held, requests, outcome }));
      expect(outcome).toBe("settled");
      const result = JSON.parse(String(log.mock.calls.at(-1)![0]));
      const check = result.checks.find((c: { name: string }) => c.name === "spec_live_conformance");
      expect(check.status).toBe(held === "healthy" ? "pass" : "skipped");
      if (held === "healthy") expect(ownerProbe).toHaveBeenCalledTimes(2);
    } finally {
      clearTimeout(timer); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await Promise.allSettled([task]);
      log.mockRestore(); process.exitCode = priorExitCode; vi.unstubAllEnvs();
      expect(server.listening).toBe(false);
    }
  });
});

describe("#161 tmux control mode", () => {
  const daemonSays = (body: unknown, env: NodeJS.ProcessEnv = {}) => makeDeps({
    env,
    fetch: async (url: string) => url.endsWith("/api/adapters/tmux/control")
      ? ({ ok: true, json: async () => body } as Response) : ({ ok: false } as Response),
  });
  const controlCheck = async (deps: DoctorDeps) =>
    (await Promise.all(runDoctorChecks(deps).asyncChecks)).find((c) => c.name === "tmux_control_mode");

  it("warns when it was asked for and the daemon's tmux server is older than 3.7c: the version, why, and what to do", async () => {
    const check = await controlCheck(daemonSays({ requested: true, state: "off", serverVersion: "3.4" }));
    expect(check?.status).toBe("warn");
    expect(check?.message).toContain("tmux 3.4");
    expect(check?.message).toContain("3.7c or later");
    expect(check?.reason).toContain("not the tmux binary");
    expect(check?.fix).toContain("rig context get reference/tmux-servers.md#moving-an-existing-team-onto-tmux-control-mode");
  });

  it("passes when control mode is on, naming the server's version", async () => {
    const check = await controlCheck(daemonSays({ requested: true, state: "on", serverVersion: "3.8" }));
    expect(check).toMatchObject({ status: "pass", message: expect.stringContaining("tmux 3.8") });
  });

  it("#2707 warns when the server allows it but no control client is connected: commands are spawned meanwhile", async () => {
    const check = await controlCheck(daemonSays({ requested: true, state: "allowed", serverVersion: "3.8" }));
    expect(check?.status).toBe("warn");
    expect(check?.message).toContain("tmux 3.8 allows it");
    expect(check?.message).toContain("no control client is connected right now");
  });

  it("#2707 names a version it doesn't recognize as unrecognized, and a missing client wrapper by its causes", async () => {
    const unknown = await controlCheck(daemonSays({ requested: true, state: "off", serverVersion: "next-3.8" }));
    expect(unknown?.message).toContain("tmux next-3.8, which isn't a tmux release known to be 3.7c or later");
    const wrapperless = await controlCheck(daemonSays({ requested: true, state: "off" }));
    expect(wrapperless?.message).toContain("Windows");
    expect(wrapperless?.message).toContain("OPENRIG_TMUX_SHELL=1");
  });

  it("says it isn't decided while the daemon hasn't read its server's version yet", async () => {
    const check = await controlCheck(daemonSays({ requested: true, state: "undecided" }));
    expect(check).toMatchObject({ status: "skipped", message: expect.stringContaining("hasn't read its tmux server's version yet") });
  });

  it("warns when this shell sets it but the daemon wasn't started with it", async () => {
    const check = await controlCheck(daemonSays({ requested: false, state: "off" }, { OPENRIG_TMUX_CONTROL: "1" }));
    expect(check).toMatchObject({ status: "warn", message: expect.stringContaining("wasn't started with it") });
    expect(check?.fix).toContain("daemon's own environment");
  });

  it("skips when it isn't asked for, or when the daemon doesn't say", async () => {
    expect(await controlCheck(daemonSays({ requested: false, state: "off" }))).toMatchObject({ status: "skipped" });
    const older = makeDeps({ env: { OPENRIG_TMUX_CONTROL: "1" }, fetch: async () => ({ ok: false } as Response) });
    expect(await controlCheck(older)).toMatchObject({ status: "skipped", message: expect.stringContaining("didn't say") });
  });
});

// An app started outside a terminal (Claude Desktop's Code tab, say) finds `rig` the way the openrig plugin does: its own
// environment's OPENRIG_RIG_BIN and PATH, then a login shell's PATH. A delivered install had `rig`'s folder on this
// terminal's PATH only, so the Code tab never heard the team. Doctor (and setup, which runs doctor's checks) says so.
describe("rig_login_shell: does a login shell find rig, where apps look it up", () => {
  const NPM_BIN = "/home/sam/.npm-global/bin";
  const RIG = `${NPM_BIN}/rig`;
  // The plugin's lookup, faked: OPENRIG_RIG_BIN when it runs, else the first `rig` on PATH that runs.
  const lookup = (opts: { login: string | null; rigs: string[]; realpath?: Record<string, string> }) => ({
    findRig: ({ env }: { env: NodeJS.ProcessEnv }) => {
      if (env.OPENRIG_RIG_BIN && opts.rigs.includes(env.OPENRIG_RIG_BIN)) return env.OPENRIG_RIG_BIN;
      return String(env.PATH ?? "").split(":").filter(Boolean).map((dir) => `${dir}/rig`).find((file) => opts.rigs.includes(file)) ?? null;
    },
    loginShellPath: () => opts.login,
    realpath: (p: string) => opts.realpath?.[p] ?? p,
  });
  const check = (overrides: Partial<DoctorDeps>) =>
    runDoctorChecks(makeDeps({ env: { SHELL: "/bin/zsh", HOME: "/home/sam", PATH: `${NPM_BIN}:/usr/bin:/bin` }, ...overrides }))
      .checks.find((c) => c.name === "rig_login_shell");
  // Doctor running from ~/.npm-global's install, with this terminal's `rig` (each of `rigs`) resolving into that same
  // install: the only case where the fix may name plain `rig` or this terminal's path.
  const PKG = "/home/sam/.npm-global/lib/node_modules/@openrig/cli";
  const sameInstall = (rigs: string[], login: string | null = "/usr/bin:/bin") => ({
    baseDir: `${PKG}/dist/commands`,
    readFile: (file: string) => file === `${PKG}/package.json` ? '{"name":"@openrig/cli"}' : null,
    rigLookup: lookup({ login, rigs, realpath: Object.fromEntries(rigs.map((rig) => [rig, `${PKG}/dist/bin-wrapper.js`])) }),
  });

  it("rig runs in this shell but a login shell doesn't find it, with no record: a warning, never a failure, with the daemon start, the zsh login-file line, OPENRIG_RIG_BIN and the reconnect", () => {
    const row = check(sameInstall([RIG]));
    expect(row).toMatchObject({ status: "warn" });
    expect(row?.message).toContain(`rig runs in this shell (${RIG}), but a login shell (zsh -l) doesn't find it, and OpenRig's home records no rig`);
    expect(row?.message).toContain("Claude Desktop's Code tab");
    // Starting the daemon with this rig records it, and that's what the plugin runs.
    expect(row?.fix).toMatch(/^Start OpenRig's daemon with this rig \(rig daemon start; if one is already running, stop it first with daemon stop, and the team's agents keep running\)/);
    expect(row?.fix).toContain(`in ~/.zprofile: export PATH="${NPM_BIN}:$PATH"`);
    expect(row?.fix).toContain(`or set OPENRIG_RIG_BIN to ${RIG} in the environment the app starts with`);
    // A restart doesn't retry the plugin's failed server; a reconnect does.
    expect(row?.fix).toContain("Then reconnect the plugin's server where the app has /mcp (openrig, Reconnect)");
    // Claude Desktop reads PATH only when it starts, so the fix says to quit and reopen it, and its plugin starts a bare node, so
    // the login PATH needs node's folder whichever way rig is found.
    expect(row?.fix).toContain("Claude Desktop reads PATH only when it starts: once PATH is set, quit it and open it again.");
    expect(row?.fix).toContain("Claude Desktop also starts the openrig plugin's server and hooks with a bare node, so its login PATH needs node's folder too");
    // In the order a person follows: node's folder goes on the login PATH before Desktop is quit and reopened.
    expect(row!.fix!.indexOf("needs node's folder too")).toBeLessThan(row!.fix!.indexOf("quit it and open it again"));
    expect(row?.fix).not.toContain("restart the app");
    // The check starts from the app's PATH, as this row does: a login shell run from this terminal inherits rig's folder.
    expect(row?.fix).toContain("Check with: rig doctor (after the PATH change this row reads OK; an OPENRIG_RIG_BIN set only for the app isn't visible here).");
    expect(row?.fix).not.toContain("-lc 'command -v");
  });

  it.each([
    ["/bin/bash", `in ~/.bash_profile (or ~/.profile when there's no ~/.bash_profile or ~/.bash_login): export PATH="${NPM_BIN}:$PATH"`, "Check with: rig doctor (after the PATH change this row reads OK; an OPENRIG_RIG_BIN set only for the app isn't visible here)."],
    ["/usr/bin/fish", `in ~/.config/fish/config.fish: fish_add_path --path --move ${NPM_BIN}`, "Check with: rig doctor (after the PATH change this row reads OK; an OPENRIG_RIG_BIN set only for the app isn't visible here)."],
    ["/bin/ksh", `in ~/.profile: export PATH="${NPM_BIN}:$PATH"`, "Check with: rig doctor (after the PATH change this row reads OK; an OPENRIG_RIG_BIN set only for the app isn't visible here)."],
  ])("%s gets its own login-file line", (shell, line, verify) => {
    const row = check({ env: { SHELL: shell, HOME: "/home/sam", PATH: `${NPM_BIN}:/usr/bin:/bin` }, ...sameInstall([RIG]) });
    expect(row?.status).toBe("warn");
    expect(row?.fix).toContain(line);
    expect(row?.fix).toContain(verify);
  });

  it("a login shell finds this rig: it passes, says where, and says it checks the lookup, not an app", () => {
    const row = check({ rigLookup: lookup({ login: `${NPM_BIN}:/usr/bin:/bin`, rigs: [RIG] }) });
    expect(row).toMatchObject({ status: "pass" });
    expect(row?.message).toContain(`A login shell (zsh -l) finds rig at ${RIG}`);
    expect(row?.message).toContain("This checks the lookup, not an app itself.");
    expect(row?.fix).toBeUndefined();
  });

  it("an OPENRIG_RIG_BIN that runs is honoured, with what an app needs for it", () => {
    const bin = "/opt/openrig/bin/rig";
    const row = check({ env: { SHELL: "/bin/zsh", HOME: "/home/sam", PATH: "/usr/bin:/bin", OPENRIG_RIG_BIN: bin }, rigLookup: lookup({ login: "/usr/bin:/bin", rigs: [bin] }) });
    expect(row).toMatchObject({ status: "pass" });
    expect(row?.message).toContain(`OPENRIG_RIG_BIN names an executable rig (${bin})`);
    expect(row?.message).toContain("an app finds it when it starts with OPENRIG_RIG_BIN in its own environment, not only in this shell");
  });

  it("a login shell that finds a different OpenRig install: a warning naming both", () => {
    const old = "/usr/local/bin/rig";
    const row = check({
      baseDir: "/home/sam/.npm-global/lib/node_modules/@openrig/cli/dist/commands",
      readFile: (p) => p.endsWith("/@openrig/cli/package.json") ? '{"name":"@openrig/cli"}' : null,
      rigLookup: lookup({ login: "/usr/local/bin:/usr/bin:/bin", rigs: [RIG, old], realpath: {
        [old]: "/usr/local/lib/node_modules/@openrig/cli/dist/bin-wrapper.js",
        [RIG]: "/home/sam/.npm-global/lib/node_modules/@openrig/cli/dist/bin-wrapper.js",
      } }),
    });
    expect(row).toMatchObject({ status: "warn" });
    expect(row?.message).toContain(`A login shell (zsh -l) finds a different rig, ${old} (from /usr/local/lib/node_modules/@openrig/cli), from the one running now (/home/sam/.npm-global/lib/node_modules/@openrig/cli)`);
    // This terminal's rig is the running install, so the Fix names its folder.
    expect(row?.fix).toContain(`Put the folder that holds this rig first on PATH in ~/.zprofile: export PATH="${NPM_BIN}:$PATH"`);
    expect(row?.fix).toContain(`or set OPENRIG_RIG_BIN to ${RIG}`);
  });

  // `/opt/new/bin/rig doctor` run by its path, while this terminal's PATH and the login shell both find the old install:
  // naming this terminal's rig would keep apps on the old one, so the Fix names the rig the person just ran instead.
  it("a different install, when this terminal's rig isn't the running one: the Fix names the rig just run, not the terminal's", () => {
    const old = "/usr/local/bin/rig";
    const row = check({
      env: { SHELL: "/bin/zsh", HOME: "/home/sam", PATH: "/usr/local/bin:/usr/bin:/bin" },
      baseDir: "/opt/new/lib/node_modules/@openrig/cli/dist/commands",
      readFile: (p) => p.endsWith("/@openrig/cli/package.json") ? '{"name":"@openrig/cli"}' : null,
      rigLookup: lookup({ login: "/usr/local/bin:/usr/bin:/bin", rigs: [old], realpath: {
        [old]: "/usr/local/lib/node_modules/@openrig/cli/dist/bin-wrapper.js",
      } }),
    });
    expect(row).toMatchObject({ status: "warn" });
    expect(row?.message).toContain("from the one running now (/opt/new/lib/node_modules/@openrig/cli)");
    expect(row?.fix).toContain('export PATH="<the folder that holds the rig you just ran>:$PATH"');
    expect(row?.fix).toContain("or set OPENRIG_RIG_BIN to the full path of the rig you just ran");
    expect(row?.fix).not.toContain("/usr/local/bin:$PATH");
    expect(row?.fix).not.toContain(`OPENRIG_RIG_BIN to ${old}`);
    // `rig doctor` here would run this terminal's old install, so the check names the rig just run.
    expect(row?.fix).toContain("Check with: <the full path of the rig you just ran> doctor (after the PATH change");
    expect(row?.fix).not.toContain("Check with: rig doctor");
  });

  it("rig on neither this shell's PATH nor a login shell's: the check runs the rig just run, since rig doctor isn't on this PATH yet", () => {
    const row = check({ env: { SHELL: "/bin/zsh", HOME: "/home/sam", PATH: "/usr/bin:/bin" }, rigLookup: lookup({ login: "/usr/bin:/bin", rigs: [] }) });
    expect(row).toMatchObject({ status: "warn" });
    expect(row?.message).toContain("Neither this shell's PATH nor a login shell's (zsh -l) has rig");
    // The folder is the one the person installed into, never guessed from npm's current prefix.
    expect(row?.fix).toContain("Start OpenRig's daemon with this rig (<the full path of the rig you just ran> daemon start;");
    expect(row?.fix).toContain('export PATH="<the folder that holds the rig you just ran>:$PATH"');
    expect(row?.fix).not.toContain("npm prefix");
    expect(row?.fix).toContain("Check with: <the full path of the rig you just ran> doctor (after the PATH change");
    expect(row?.fix).not.toContain("Check with: rig doctor");
  });

  // A delivered install: OpenRig in ~/.npm-global, which neither the app's PATH nor a login shell's has. Its daemon, started
  // from a terminal where rig works, recorded its rig in OpenRig's home, and the openrig plugin runs that one.
  it("a login shell doesn't find rig, but OpenRig's home records its daemon's rig: a pass naming it, read from this shell's environment", () => {
    const command = ["/opt/homebrew/bin/node", "/home/sam/.npm-global/lib/node_modules/@openrig/cli/dist/bin-wrapper.js"];
    const seen: NodeJS.ProcessEnv[] = [];
    const row = check({ rigLookup: { ...lookup({ login: "/usr/bin:/bin", rigs: [RIG] }), recordedRig: ({ env }) => { seen.push(env); return command; } } });
    expect(row).toMatchObject({ status: "pass" });
    expect(row?.message).toContain(`A login shell (zsh -l) doesn't find rig, but OpenRig's home records the rig its daemon last started with (${command[1]}, run on ${command[0]})`);
    expect(row?.message).toContain("the openrig plugin runs that one when an app such as Claude Desktop's Code tab finds rig on no PATH");
    expect(row?.message).toContain("This checks the lookup, not an app itself.");
    expect(row?.fix).toBeUndefined();
    expect(seen).toEqual([{ SHELL: "/bin/zsh", HOME: "/home/sam", PATH: `${NPM_BIN}:/usr/bin:/bin` }]);
  });

  it("a login shell that finds rig is still the answer when there's a record too: the record is the plugin's last place to look", () => {
    const row = check({ rigLookup: { ...lookup({ login: `${NPM_BIN}:/usr/bin:/bin`, rigs: [RIG] }), recordedRig: () => ["/n", "/e"] } });
    expect(row).toMatchObject({ status: "pass", message: expect.stringContaining(`finds rig at ${RIG}`) });
  });

  // `/opt/new/bin/rig doctor` run by its full path, while this terminal's PATH has an older install's rig and neither the app's
  // nor a login shell's PATH has one, with no record: plain `rig daemon start` would start the other install.
  it("this terminal's rig is another install, with no login-shell rig and no record: the fix names the rig just run, never plain rig", () => {
    const other = "/usr/local/bin/rig";
    const row = check({ env: { SHELL: "/bin/zsh", HOME: "/home/sam", PATH: "/usr/local/bin:/usr/bin:/bin" },
      baseDir: "/opt/new/lib/node_modules/@openrig/cli/dist/commands",
      readFile: (file) => file.endsWith("/@openrig/cli/package.json") ? '{"name":"@openrig/cli"}' : null,
      rigLookup: { ...lookup({ login: "/usr/bin:/bin", rigs: [other], realpath: { [other]: "/usr/local/lib/node_modules/@openrig/cli/dist/bin-wrapper.js" } }), recordedRig: () => null } });
    expect(row).toMatchObject({ status: "warn" });
    expect(row?.message).toContain(`rig runs in this shell (${other})`);
    expect(row?.fix).toMatch(/^Start OpenRig's daemon with this rig \(<the full path of the rig you just ran> daemon start;/);
    expect(row?.fix).toContain('export PATH="<the folder that holds the rig you just ran>:$PATH"');
    expect(row?.fix).toContain("or set OPENRIG_RIG_BIN to the full path of the rig you just ran in the environment the app starts with");
    expect(row?.fix).toContain("Check with: <the full path of the rig you just ran> doctor");
    expect(row?.fix).not.toContain(other);
    expect(row?.fix).not.toContain("(rig daemon start");
  });

  it("no login shell answers: a record is still the plugin's last place to look, so it passes; without one it's skipped", () => {
    const row = check({ rigLookup: { ...lookup({ login: null, rigs: [RIG] }), recordedRig: () => ["/n/node", "/e/dist/bin-wrapper.js"] } });
    expect(row).toMatchObject({ status: "pass" });
    expect(row?.message).toContain("Couldn't read a login shell's PATH (zsh -l), but OpenRig's home records the rig its daemon last started with (/e/dist/bin-wrapper.js, run on /n/node)");
    expect(check({ rigLookup: { ...lookup({ login: null, rigs: [RIG] }), recordedRig: () => null } })).toMatchObject({ status: "skipped" });
  });

  // Windows has no /bin/sh and no login shell for an app to ask: the plugin's login stage runs only when its own environment
  // sets SHELL. The row must not name `sh -l`, or run a login shell through cmd.exe, for a lookup that has no such stage.
  describe("on Windows", () => {
    const WIN_HOME = "C:\\Users\\sam\\.openrig-not-there";
    const winCheck = (env: NodeJS.ProcessEnv, overrides: Partial<DoctorDeps> = {}) =>
      runDoctorChecks(makeDeps({ platform: "win32", env: { USERPROFILE: "C:\\Users\\sam", OPENRIG_HOME: WIN_HOME, PATH: "C:\\Windows\\system32", ...env }, ...overrides }))
        .checks.find((c) => c.name === "rig_login_shell");

    it.each([
      ["no SHELL, as in PowerShell or cmd", {}],
      ["Git Bash's SHELL", { SHELL: "C:\\Program Files\\Git\\usr\\bin\\bash.exe" }],
    ])("with %s, it asks no login shell and says why it checked nothing", (_label, env) => {
      const execd: string[] = [];
      const row = winCheck(env, { exec: (cmd: string) => { execd.push(cmd); return ""; } });
      expect(row).toMatchObject({ status: "skipped" });
      expect(row?.message).toContain("Windows has no login shell for an app to ask");
      expect(row?.message).toContain("OPENRIG_RIG_BIN, then PATH, in the app's own environment");
      expect(row?.message).not.toContain("sh -l");
      expect(row?.message).not.toContain("bash.exe -l");
      expect(execd.filter((cmd) => cmd.includes("-lc"))).toEqual([]);
    });

    it("OpenRig's home recording a rig is still the plugin's last place to look, so it passes", () => {
      const row = winCheck({}, { rigLookup: { ...lookup({ login: null, rigs: [] }), recordedRig: () => ["C:\\node\\node.exe", "C:\\cli\\dist\\bin-wrapper.js"] } });
      expect(row).toMatchObject({ status: "pass" });
      expect(row?.message).toContain("Windows has no login shell for an app to ask, but OpenRig's home records the rig its daemon last started with");
    });

    it("an OPENRIG_RIG_BIN that runs is still honoured", () => {
      const bin = "C:\\tools\\rig.cmd";
      const row = winCheck({ OPENRIG_RIG_BIN: bin }, { rigLookup: lookup({ login: null, rigs: [bin] }) });
      expect(row).toMatchObject({ status: "pass" });
      expect(row?.message).toContain(`OPENRIG_RIG_BIN names an executable rig (${bin})`);
    });
  });

  it.each([null, "/usr/local/bin:/usr/bin:/bin", `${NPM_BIN}:/usr/bin:/bin`])(
    "a working explicit executable takes precedence even when the login path is %s", (login) => {
      const bin = "/opt/chosen rig/bin/rig";
      const base = lookup({ login, rigs: [bin, RIG, "/usr/local/bin/rig"] });
      const loginProbe = vi.fn(base.loginShellPath);
      const row = check({ env: { SHELL: "/bin/zsh", PATH: `${NPM_BIN}:/usr/bin:/bin`, OPENRIG_RIG_BIN: bin },
        rigLookup: { ...base, loginShellPath: loginProbe } });
      expect(row).toMatchObject({ status: "pass" });
      expect(row?.message).toContain(`OPENRIG_RIG_BIN names an executable rig (${bin})`);
      expect(row?.message).toContain("in its own environment");
      expect(loginProbe).not.toHaveBeenCalled();
    });

  it("an unusable explicit executable still checks the login path", () => {
    const row = check({ env: { SHELL: "/bin/zsh", PATH: `${NPM_BIN}:/usr/bin:/bin`, OPENRIG_RIG_BIN: "/missing/rig" },
      rigLookup: lookup({ login: `${NPM_BIN}:/usr/bin:/bin`, rigs: [RIG] }) });
    expect(row).toMatchObject({ status: "pass", message: expect.stringContaining(`finds rig at ${RIG}`) });
  });

  it("quotes a fish repair path containing spaces", () => {
    const dir = "/home/sam/My Tools/bin";
    const row = check({ env: { SHELL: "/usr/bin/fish", PATH: `${dir}:/usr/bin:/bin` }, ...sameInstall([`${dir}/rig`]) });
    expect(row?.fix).toContain(`fish_add_path --path --move '${dir}'`);
  });

  it("the fish repair still finds rig on later logins when config.fish sets PATH", async (ctx) => {
    const { spawnSync } = await import("node:child_process");
    if (spawnSync("fish", ["--version"]).status !== 0) { ctx.skip(); return; }
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { tmpdir } = await import("node:os");
    const home = fs.mkdtempSync(path.join(tmpdir(), "openrig-fish-login-"));
    try {
      const dir = path.join(home, 'My Tools $v `literal` "quoted"', "bin");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "rig"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      // Doctor runs from the install this rig belongs to, a package at the top of this home.
      const row = check({ env: { SHELL: "/usr/bin/fish", PATH: dir }, baseDir: path.join(home, "dist", "commands"),
        readFile: (file) => file === path.join(home, "package.json") ? '{"name":"@openrig/cli"}' : null,
        rigLookup: lookup({ login: "/usr/bin:/bin", rigs: [path.join(dir, "rig")] }) });
      const repair = row?.fix?.match(/fish_add_path .*?(?=, and node|, then restart)/)?.[0];
      expect(repair).toBeDefined();
      const config = path.join(home, ".config", "fish");
      fs.mkdirSync(config, { recursive: true });
      fs.writeFileSync(path.join(config, "config.fish"), `set -gx PATH /usr/bin /bin\n${repair}\n`);
      for (let i = 0; i < 3; i++) {
        const result = spawnSync("fish", ["-lc", "command -v rig"], {
          env: { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), PATH: process.env.PATH }, encoding: "utf8", timeout: 10_000,
        });
        expect(result.status, `login ${i}: ${result.stderr}`).toBe(0);
        expect(result.stdout.trim()).toBe(path.join(dir, "rig"));
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it("the fish repair for a different install puts this rig first when the login PATH already holds its folder behind the other", async (ctx) => {
    const { spawnSync } = await import("node:child_process");
    const fish = spawnSync("sh", ["-c", "command -v fish"], { encoding: "utf8" }).stdout.trim();
    if (!fish) { ctx.skip(); return; }
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { tmpdir } = await import("node:os");
    const home = fs.mkdtempSync(path.join(tmpdir(), "openrig-fish-first-"));
    try {
      const other = path.join(home, "old", "bin");
      const dir = path.join(home, "My Tools", "bin");
      for (const d of [other, dir]) {
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, "rig"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      // The app's login PATH finds the other install first and holds this rig's folder after it.
      const loginPath = `${other}:${dir}:/usr/bin:/bin`;
      const row = check({ env: { SHELL: "/usr/bin/fish", HOME: home, PATH: `${dir}:/usr/bin:/bin` },
        baseDir: "/new/lib/node_modules/@openrig/cli/dist/commands",
        readFile: (p) => p.endsWith("/@openrig/cli/package.json") ? '{"name":"@openrig/cli"}' : null,
        rigLookup: lookup({ login: loginPath, rigs: [path.join(other, "rig"), path.join(dir, "rig")], realpath: {
          [path.join(other, "rig")]: "/old/lib/node_modules/@openrig/cli/dist/bin-wrapper.js",
          [path.join(dir, "rig")]: "/new/lib/node_modules/@openrig/cli/dist/bin-wrapper.js",
        } }) });
      expect(row?.message).toContain("finds a different rig");
      const repair = row?.fix?.match(/fish_add_path .*?(?=, or set OPENRIG_RIG_BIN)/)?.[0];
      expect(repair).toBeDefined();
      const config = path.join(home, ".config", "fish");
      fs.mkdirSync(config, { recursive: true });
      fs.writeFileSync(path.join(config, "config.fish"), `${repair}\n`);
      for (let i = 0; i < 3; i++) {
        const result = spawnSync(fish, ["-lc", "command -v rig"], {
          env: { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), PATH: loginPath }, encoding: "utf8", timeout: 10_000,
        });
        expect(result.status, `login ${i}: ${result.stderr}`).toBe(0);
        expect(result.stdout.trim()).toBe(path.join(dir, "rig"));
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it.each(["zsh", "bash"])("the %s repair preserves literal dollar and backtick characters in the directory", (shell) => {
    const dir = '/home/sam/Tools $v `literal` "quoted"/bin';
    const row = check({ env: { SHELL: `/bin/${shell}`, PATH: `${dir}:/usr/bin:/bin` }, ...sameInstall([`${dir}/rig`]) });
    expect(row?.fix).toContain('export PATH="/home/sam/Tools \\$v \\`literal\\` \\"quoted\\"/bin:$PATH"');
  });

  it("the login shell starts from an app's PATH, not this terminal's, so this terminal's rig can't make it pass", () => {
    const seen: Array<string | undefined> = [];
    const base = lookup({ login: "/usr/bin:/bin", rigs: [RIG] });
    const row = check({ platform: "darwin", rigLookup: { ...base, loginShellPath: ({ env }) => { seen.push(env.PATH); return "/usr/bin:/bin"; } } });
    expect(seen).toEqual(["/usr/bin:/bin:/usr/sbin:/sbin"]);
    expect(row?.status).toBe("warn");
  });

  // Found is not started: the npm `rig` runs on the `node` the login PATH gives it, as the plugin starts it. A login PATH
  // with `rig`'s folder and no `node` (nvm loaded only in ~/.zshrc, say) passed the lookup while the app's rig couldn't start.
  it("a login shell finds rig but it doesn't start there: a warning saying what failed, with node's repair line", () => {
    const nvm = "/home/sam/.nvm/versions/node/v22.14.0/bin";
    const broken = { starts: () => ({ ok: false as const, detail: "/usr/bin/env: 'node': No such file or directory" }), nodeBin: () => `${nvm}/node` };
    const same = sameInstall([RIG], `${NPM_BIN}:/usr/bin:/bin`);
    const row = check({ ...same, rigLookup: { ...same.rigLookup, ...broken } });
    expect(row).toMatchObject({ status: "warn" });
    expect(row?.message).toContain(`A login shell (zsh -l) finds rig at ${RIG}, but it doesn't start with that shell's PATH (/usr/bin/env: 'node': No such file or directory)`);
    expect(row?.fix).toContain(`in ~/.zprofile: export PATH="${nvm}:$PATH"`);
    expect(row?.fix).toContain("then restart the app (Claude Desktop: quit it and open it again, since it reads PATH only when it starts)");
    expect(row?.fix).toContain("Check with: rig doctor (after the PATH change this row reads OK; an OPENRIG_RIG_BIN set only for the app isn't visible here).");
    // This terminal's rig from another install than the one running doctor: the check names the rig just run instead.
    const other = check({ rigLookup: { ...lookup({ login: `${NPM_BIN}:/usr/bin:/bin`, rigs: [RIG] }), ...broken } });
    expect(other?.fix).toContain("Check with: <the full path of the rig you just ran> doctor");
  });

  it("the rig a login shell finds is started once, with that shell's PATH, before it passes", () => {
    const login = `${NPM_BIN}:/usr/bin:/bin`;
    const calls: Array<[string, string]> = [];
    const row = check({ rigLookup: { ...lookup({ login, rigs: [RIG] }), starts: (file, { PATH }) => { calls.push([file, PATH]); return { ok: true }; } } });
    expect(calls).toEqual([[RIG, login]]);
    expect(row).toMatchObject({ status: "pass" });
    expect(row?.message).toContain("and it starts with that shell's PATH");
  });

  it("by default it starts the found rig through doctor's runner, bounded at 10 s, and reads why from what it printed", () => {
    const seen: Array<[string, number | undefined]> = [];
    const row = check({
      exec: (cmd: string, opts?: { timeoutMs?: number }) => {
        seen.push([cmd, opts?.timeoutMs]);
        if (cmd.includes("'--version'")) throw Object.assign(new Error("Command failed"), { status: 127, stderr: "/usr/bin/env: 'node': No such file or directory\n" });
        return "";
      },
      rigLookup: lookup({ login: `${NPM_BIN}:/usr/bin:/bin`, rigs: [RIG] }),
    });
    expect(seen).toContainEqual([`'env' 'PATH=${NPM_BIN}:/usr/bin:/bin' '${RIG}' '--version'`, 10_000]);
    expect(row).toMatchObject({ status: "warn", message: expect.stringContaining("(/usr/bin/env: 'node': No such file or directory)") });
  });

  it("a rig that fails to start and says why only on stdout: the warning quotes that line", () => {
    const row = check({
      exec: (cmd: string) => {
        if (cmd.includes("'--version'")) throw Object.assign(new Error("Command failed"), { status: 1, stderr: "", stdout: "\nrig: this build needs Node 22 or newer\n" });
        return "";
      },
      rigLookup: lookup({ login: `${NPM_BIN}:/usr/bin:/bin`, rigs: [RIG] }),
    });
    expect(row).toMatchObject({ status: "warn", message: expect.stringContaining("(rig: this build needs Node 22 or newer)") });
  });

  it("no login shell answers: skipped, saying it wasn't checked", () => {
    expect(check({ rigLookup: lookup({ login: null, rigs: [RIG] }) })).toMatchObject({ status: "skipped", message: expect.stringContaining("Couldn't read a login shell's PATH (zsh -l)") });
  });

  it("by default it reads the login shell through doctor's own command runner, so a test's runner stays in charge", () => {
    const seen: string[] = [];
    const row = check({ exec: (cmd: string) => { seen.push(cmd); return ""; } });
    expect(row?.status).toBe("skipped");
    const probe = seen.find((cmd) => cmd.includes("-lc") && cmd.includes("__OPENRIG_LOGIN_PATH__"));
    // The login shell starts from an app's PATH (darwin here), set on the command line since the runner keeps this environment.
    expect(probe?.startsWith("'env' 'PATH=/usr/bin:/bin:/usr/sbin:/sbin' '/bin/zsh' '-lc'")).toBe(true);
  });
});

describe("sqlite_binary: rig doctor opens a database with the CLI's better-sqlite3", () => {
  const row = async (deps: DoctorDeps) => (await Promise.all(runDoctorChecks(deps, []).asyncChecks)).find((c) => c.name === "sqlite_binary");
  const linux = { platform: "linux" as NodeJS.Platform };

  it("a binary that opens a database passes", async () => {
    expect(await row(makeDeps({ ...linux, openSqlite: async () => ({ ok: true }) }))).toMatchObject({ status: "pass", message: expect.stringContaining("opens a database") });
  });

  it("the real probe opens one here, in a child process", async () => {
    expect(await row(makeDeps({ platform: process.platform, openSqlite: undefined }))).toMatchObject({ status: "pass" });
  });

  it("a missing binary on a platform with one fails, names it missing, and says to reinstall with the tool used", async () => {
    const check = await row(makeDeps({ ...linux, openSqlite: async () => ({ ok: false, code: "MODULE_NOT_FOUND", detail: "Cannot find module '/x/better-sqlite3/build/Release/better_sqlite3.node'" }) }));
    expect(check).toMatchObject({ status: "fail", fix: expect.stringContaining("Reinstall @openrig/cli with the tool you installed it with") });
    expect(check?.message).toContain(`The native binary for linux-${process.arch} is missing`);
  });

  it("a platform with no binary says so, rather than advising a reinstall that can't help", async () => {
    const check = await row(makeDeps({ platform: "freebsd" as NodeJS.Platform, openSqlite: async () => ({ ok: false, code: "MODULE_NOT_FOUND", detail: "Cannot find module '/x/better_sqlite3.node'" }) }));
    expect(check).toMatchObject({ status: "fail", fix: "Run OpenRig on Linux, macOS or Windows, on x64 or arm64." });
    expect(check?.message).toContain("has no binary for freebsd-");
  });

  it("a binary that can't be loaded is named damaged", async () => {
    const check = await row(makeDeps({ ...linux, openSqlite: async () => ({ ok: false, code: "ERR_DLOPEN_FAILED", detail: "invalid ELF header" }) }));
    expect(check).toMatchObject({ status: "fail", fix: expect.stringContaining("Reinstall @openrig/cli") });
    expect(check?.message).toContain("couldn't be loaded (damaged, or built for another system)");
  });

  it("a crash in the open is reported by doctor, which carries on with its other rows", async () => {
    const { checks, asyncChecks } = runDoctorChecks(makeDeps({ ...linux, openSqlite: async () => ({ ok: false, detail: "database open was killed by SIGSEGV" }) }), []);
    const all = await Promise.all(asyncChecks);
    expect(all.find((c) => c.name === "sqlite_binary")).toMatchObject({ status: "fail", message: expect.stringContaining("killed by SIGSEGV") });
    expect(checks.find((c) => c.name === "node_version")).toBeDefined();
    expect(all.some((c) => c.name === "port")).toBe(true);
  });

  it("an incomplete install without better-sqlite3 at all fails and says to reinstall", async () => {
    const check = await row(makeDeps({ ...linux, openSqlite: async () => ({ ok: false, missingPackage: true, code: "MODULE_NOT_FOUND", detail: "Cannot find module 'better-sqlite3'" }) }));
    expect(check).toMatchObject({ status: "fail", message: expect.stringContaining("isn't installed with @openrig/cli"), fix: expect.stringContaining("Reinstall") });
  });

  it("a probe that couldn't start is not checked, never a failure", async () => {
    expect(await row(makeDeps({ ...linux, openSqlite: async () => ({ ok: false, notRun: true, detail: "spawnSync EPERM" }) }))).toMatchObject({ status: "skipped" });
  });
});
