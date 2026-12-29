import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createProgram } from "../src/index.js";
import { Command } from "commander";
import { parse as parseYaml } from "yaml";
import { setupCommand, runSetup, goldenPathNextSteps, offerLoginPath, sameInstallOf, loginBinDir, bashLoginProfile, answerYes, installingAgentReminderLines, permissionPolicyMenuLines, parseSetupProviders, routerLineLines, type SetupDeps, type SetupResult, type SetupStep } from "../src/commands/setup.js";
import { ConfigStore } from "../src/config-store.js";
import type { DoctorDeps } from "../src/commands/doctor.js";

function makeDeps(overrides?: Partial<SetupDeps>): SetupDeps {
  return {
    exec: (cmd: string) => {
      if (cmd === "herdr --version") return "herdr 0.9.3\n";
      if (cmd === "brew --version") return "Homebrew 4.0\n";
      if (cmd === "tmux -V") return "tmux 3.4\n";
      if (cmd === "cmux capabilities --json") return '{"capabilities":[]}\n';
      if (cmd === "cmux --help") return "cmux help\n";
      if (cmd === "claude --version") return "2.1.101 (Claude Code)\n";
      if (cmd === "claude auth status") return "Authenticated\n";
      if (cmd === "codex --version") return "codex-cli 0.118.0\n";
      if (cmd === "codex login status") return "Logged in\n";
      if (cmd === "jq --version") return "jq-1.7\n";
      if (cmd === "gh --version") return "gh 2.0\n";
      return "";
    },
    readFile: () => null,
    writeFile: vi.fn(),
    exists: () => false,
    platform: "darwin",
    mkdirp: vi.fn(),
    // Never the person's real config: a path that doesn't exist reads as unanswered.
    routerLineStore: new ConfigStore(join(tmpdir(), "setup-router-line-none", "config.json")),
    recordProviders: vi.fn(),
    // Never this machine's own network: no Tailscale address unless a case gives one.
    daemonBind: () => ({ explicit: false, tailscaleIp: null }),
    ...overrides,
  };
}

it.each(["win32", "linux"])("setup capture uses its selected %s configuration platform", async platform => {
  const base = makeDeps({ platform });
  const commands: string[] = [];
  await runSetup({ ...base, exec: (cmd, opts) => { commands.push(cmd); return base.exec(cmd, opts); } }, { herdr: false, ghostty: false });
  const probe = commands.filter(cmd => cmd.includes("openrig-check-"));
  expect(probe).toHaveLength(3);
  expect(probe.every(cmd => cmd.includes(platform === "win32" ? "-f NUL " : "-f /dev/null "))).toBe(true);
});

it.each(["primary", "rc", "fallback", "explicit", "tilde", "disabled", "empty"])("native setup targets the selected psmux configuration (%s)", async selection => {
  const home = "C:/synthetic-psmux-home";
  const files = new Map<string, string>([
    [`${home}/.tmux.conf`, "# existing fallback\n"],
    ...(selection === "primary" ? [[`${home}/.psmux.conf`, "# existing primary\n"] as [string, string]] : []),
    ...(["primary", "rc"].includes(selection) ? [[`${home}/.psmuxrc`, "# existing rc\n"] as [string, string]] : []),
  ]);
  const before = new Map(files);
  const expected = selection === "primary" ? `${home}/.psmux.conf` : selection === "rc" ? `${home}/.psmuxrc`
    : ["explicit", "tilde"].includes(selection) ? `${home}/custom.conf` : `${home}/.tmux.conf`;
  const result = await runSetup(makeDeps({ platform: "win32", env: { HOME: "C:/different-msys-home", USERPROFILE: home, ...(selection === "explicit" ? { psmux_config_file: expected } : selection === "tilde" ? { PSMUX_CONFIG_FILE: "~/custom.conf" } : selection === "disabled" ? { PSMUX_CONFIG_FILE: "NUL" } : selection === "empty" ? { PSMUX_CONFIG_FILE: "" } : {}) },
    exists: file => files.has(file), readFile: file => files.get(file) ?? null, writeFile: (file, content) => { files.set(file, content); } }), { herdr: false, ghostty: false });
  if (["disabled", "empty"].includes(selection)) {
    expect(files).toEqual(before);
    expect(result.steps.find(step => step.id === "tmux_config")?.status).toBe(selection === "empty" ? "warn" : "skipped");
  } else {
    expect(files.get(expected)).toContain("# OpenRig managed block");
    for (const [file, content] of before) if (file !== expected) expect(files.get(file)).toBe(content);
  }
});

it("native setup refuses readiness when the required multiplexer is absent", async () => {
  const base = makeDeps();
  const exec = vi.fn((cmd: string) => {
    if (cmd === "tmux -V") throw new Error("'tmux' is not recognized as an internal or external command");
    return base.exec(cmd);
  });
  const result = await runSetup(makeDeps({ platform: "win32", exec }), { herdr: false, ghostty: false });
  expect(result.steps.find(step => step.id === "tmux_install")).toMatchObject({ status: "fail", fixHint: expect.stringContaining("psmux") });
  expect(result.ready).toBe(false);
  expect(exec.mock.calls.some(([cmd]) => cmd.startsWith("brew "))).toBe(false);
});

it.each([undefined, ""])("native setup resolves USERPROFILE when HOME is %s without a literal tilde path", async homeValue => {
  const writes = vi.fn(), reads: string[] = [];
  const profile = "C:/synthetic 用户/profile";
  const result = await runSetup(makeDeps({
    platform: "win32", env: { HOME: homeValue, USERPROFILE: profile, XDG_CONFIG_HOME: "C:/synthetic-config" },
    writeFile: writes, readFile: file => { reads.push(file); return null; },
  }), { herdr: false, ghostty: false });
  expect(result.steps.find(step => step.id === "tmux_config")?.status).toBe("applied");
  expect(writes.mock.calls.some(([file]) => file === `${profile}/.tmux.conf`)).toBe(true);
  expect(writes.mock.calls.some(([file]) => String(file).startsWith("~"))).toBe(false);
  expect(reads).toContain(`${profile}/.tmux.conf`);
  expect(reads).not.toContain("C:/synthetic-config/tmux/tmux.conf");
  expect(reads).not.toContain("/etc/tmux.conf");
});

it.each([false, true])("native setup reads copied home/config key variants (blank canonical HOME: %s)", async blankCanonical => {
  const writes = vi.fn(), reads: string[] = [];
  const profile = "C:/synthetic 中文/profile", config = "C:/synthetic config";
  const env = blankCanonical
    ? { HOME: "", home: "C:/shadowed-home", userprofile: profile, xdg_config_home: config }
    : { home: "C:/unused-msys-home", userprofile: profile, xdg_config_home: config };
  await runSetup(makeDeps({ platform: "win32", env, writeFile: writes, readFile: file => { reads.push(file); return null; } }), { herdr: false, ghostty: false });
  expect(writes.mock.calls.some(([file]) => file === `${profile}/.tmux.conf`)).toBe(true);
  expect(writes.mock.calls.some(([file]) => String(file).includes("shadowed-home"))).toBe(false);
  expect(reads).toContain(`${profile}/.tmux.conf`);
  expect(reads).not.toContain(`${config}/tmux/tmux.conf`);
  expect(reads).not.toContain("/etc/tmux.conf");
});

function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const orig = console.log;
  let exitCode: number | undefined;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  const origExitCode = process.exitCode;
  return fn()
    .then(() => {
      exitCode = process.exitCode;
      process.exitCode = origExitCode;
      return { logs, exitCode };
    })
    .finally(() => { console.log = orig; });
}

// The daemon writes OpenRig's activity hooks to the Codex home's hooks.json when that file already exists, and inline in
// config.toml otherwise; their trust and the hooks feature stay in config.toml. Setup's list says the same, per home.
it.each([false, true])("names hooks.json for the activity hooks only when the Codex home already has one: %s", async (hasHooksJson) => {
  const result = await runSetup(makeDeps({ env: { HOME: "/synthetic/home", CODEX_HOME: "/synthetic/codex" },
    exists: (p: string) => hasHooksJson && p === join("/synthetic/codex", "hooks.json") }), { dryRun: true });
  const config = result.runtimeConfig.find((d) => d.runtime === "codex" && d.path.startsWith("$CODEX_HOME/config.toml"))!.purpose;
  const hooksJson = result.runtimeConfig.find((d) => d.runtime === "codex" && d.path.startsWith("$CODEX_HOME/hooks.json"));
  expect(config).toContain("Codex hooks turned on");
  if (hasHooksJson) {
    expect(result.runtimeConfig).toHaveLength(9);
    expect(hooksJson?.purpose).toContain("OpenRig's four activity hooks (SessionStart, UserPromptSubmit, Stop and PermissionRequest)");
    expect(config).toContain("the trust for OpenRig's four activity hooks");
    expect(config).not.toContain("OpenRig's four activity hooks and their trust");
  } else {
    expect(result.runtimeConfig).toHaveLength(8);
    expect(hooksJson).toBeUndefined();
    expect(config).toContain("OpenRig's four activity hooks and their trust");
  }
});

function expectRuntimeConfigDisclosure(result: SetupResult): void {
  // Setup leaves cmux configuration alone; only managed runtime disclosures remain.
  expect(result.runtimeConfig).toHaveLength(8);
  expect(result.runtimeConfig.find((d) => d.path === "~/.claude/settings.json")).toBeUndefined();
  // The other writes are disclosed beside the router-line choice: guidance blocks, plugins, ignore entries.
  // (The context collector no longer writes into the project: it lives in instance state, #3768.)
  expect(result.runtimeConfig.map((d) => `${d.runtime} ${d.path}`)).toEqual(expect.arrayContaining([
    "claude-code CLAUDE.md (or CLAUDE.local.md when the rig chooses it)", "codex AGENTS.md",
    "codex .codex/plugins/<plugin>", "codex .git/info/exclude",
  ]));
  expect(result.runtimeConfig).toEqual(expect.arrayContaining([
    {
      scope: "global",
      runtime: "claude-code",
      path: "~/.claude.json or <CLAUDE_CONFIG_DIR>/.claude.json",
      purpose: "Pre-trust managed workspaces and mark Claude onboarding complete. Explicit permission modes use the launch-selected HOME/config; classic startup uses the daemon home.",
    },
    {
      scope: "project",
      runtime: "claude-code",
      path: ".claude/settings.local.json",
      purpose: expect.stringContaining("statusLine"),
    },
    {
      scope: "project",
      runtime: "claude-code",
      path: ".mcp.json",
      purpose: expect.stringMatching(/^Merge MCP fragments a team selects\. /),
    },
  ]));
  // The Codex config the seats use: OpenRig's own Codex home when the person's sign-in can be shared with it (this
  // environment's), else the person's own. Either way the entry names it and what OpenRig writes there.
  expect(result.codexSeatHome, "setup says which Codex home new Codex seats use").toBeDefined();
  const seatHome = result.codexSeatHome!;
  expect(seatHome.kind).toMatch(/^(own|shared|chosen)$/);
  const codexEntry = result.runtimeConfig.find((d) => d.runtime === "codex" && d.scope === "global" && d.path.includes("config.toml"))!;
  expect(codexEntry.path).toBe(seatHome.kind === "own" ? `${seatHome.home}/config.toml (OpenRig's own Codex home for its Codex seats)`
    : "$CODEX_HOME/config.toml (default: ~/.codex/config.toml)");
  expect(codexEntry.purpose).toContain("the openrig marketplace and openrig-core plugin");
  // Each kind of Codex config change is named, the stock MCP servers with their endpoints.
  const codex = codexEntry.purpose;
  for (const named of ["each Codex seat's folder as a workspace", "OpenRig's four activity hooks and their trust", "Codex hooks turned on",
    "exa (https://mcp.exa.ai/mcp) and context7 (https://mcp.context7.com/mcp)", "configured, not a record of any call"]) {
    expect(codex).toContain(named);
  }
  // Both runtimes say what the stock MCP servers are for and where a tool request goes, before any seat starts. Only Claude
  // Code's says it may connect at startup (its settings approve them in advance); Codex's startup contact wasn't measured.
  const claudeMcp = result.runtimeConfig.find((d) => d.runtime === "claude-code" && d.path === ".mcp.json")!.purpose;
  const claudeSettings = result.runtimeConfig.find((d) => d.runtime === "claude-code" && d.path === ".claude/settings.local.json")!.purpose;
  const uses = "The exa server is for web search, page reading and research, and context7 for library documentation.";
  const request = "When an agent uses one of their tools, the request it writes goes to that service, and that request can include project information.";
  for (const named of ["OpenRig's stock agents select the MCP servers exa (https://mcp.exa.ai/mcp) and context7 (https://mcp.context7.com/mcp).",
    uses, "Claude Code approves them in advance (.claude/settings.local.json, above) and may connect at startup.", request,
    "A custom agent spec need not select them.", "These settings also apply to your own Claude Code sessions in the same folder"]) {
    expect(claudeMcp).toContain(named);
  }
  expect(claudeSettings).toContain("approves their MCP servers, exa and context7, in advance (enabledMcpjsonServers");
  for (const named of [uses, request, seatHome.kind === "own" ? "Your own Codex sessions don't read it." : "These reach your own Codex sessions that use the same Codex home."]) {
    expect(codex).toContain(named);
  }
  expect(codex).not.toContain("connect at startup");
}

describe("rig setup", () => {
  it("advises custom tmux users without changing the inheritance setting or requiring a step", async () => {
    const writes = vi.fn();
    const result = await runSetup(makeDeps({
      readFile: file => file.endsWith("/.tmux.conf") ? "set -g default-command custom-shell\n" : null,
      writeFile: writes,
    }), {});
    expect(result.ready).toBe(true);
    expect(result.steps.find(step => step.id === "tmux_environment")?.message).toContain("rig config set terminal.inherit_tmux_environment true");
    expect(writes.mock.calls.some(([file]) => String(file).endsWith("config.json"))).toBe(false);
  });

  it("does not label the stock managed tmux block as a custom environment setup", async () => {
    const result = await runSetup(makeDeps({ readFile: file => file.endsWith("/.tmux.conf")
      ? "# OpenRig managed block\nset -g mouse on\nset -g history-limit 50000\n# End # OpenRig managed block\n" : null }), {});
    expect(result.steps.find(step => step.id === "tmux_environment")).toBeUndefined();
    expect(result.ready).toBe(true);
  });

  it("wired via createProgram", async () => {
    const program = createProgram();
    const setupCmd = program.commands.find((c) => c.name() === "setup");
    expect(setupCmd).toBeDefined();
  });

  it("--dry-run --json returns structured plan with core profile and expected step ids", async () => {
    const deps = makeDeps();
    const program = new Command();
    program.addCommand(setupCommand(deps));

    const { logs } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "setup", "--dry-run", "--json"]),
    );

    const result = JSON.parse(logs.join("\n")) as SetupResult;
    expect(result.profile).toBe("core");
    expect(result.platform).toBe("darwin");
    const stepIds = result.steps.map((s) => s.id);
    expect(stepIds).toContain("brew");
    expect(stepIds).toContain("tmux_install");
    expect(stepIds).toContain("herdr_install");
    expect(stepIds).toContain("claude_install");
    expect(stepIds).toContain("claude_auth");
    expect(stepIds).toContain("codex_install");
    expect(stepIds).toContain("codex_auth");
    expect(stepIds).toContain("tmux_config");
    expect(stepIds).toContain("verify");
    // No full-profile extras
    expect(stepIds).not.toContain("jq_install");
    expect(stepIds).not.toContain("gh_install");
    // All steps should be skipped in dry run
    expect(result.steps.every((s) => s.status === "skipped")).toBe(true);
    expectRuntimeConfigDisclosure(result);
  });

  it("--dry-run --full --json includes full profile with core + extra step ids", async () => {
    const deps = makeDeps();
    const program = new Command();
    program.addCommand(setupCommand(deps));

    const { logs } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "setup", "--dry-run", "--full", "--json"]),
    );

    const result = JSON.parse(logs.join("\n")) as SetupResult;
    expect(result.profile).toBe("full");
    const stepIds = result.steps.map((s) => s.id);
    // Core steps still present
    expect(stepIds).toContain("brew");
    expect(stepIds).toContain("tmux_install");
    expect(stepIds).toContain("herdr_install");
    expect(stepIds).toContain("claude_install");
    expect(stepIds).toContain("claude_auth");
    expect(stepIds).toContain("codex_install");
    expect(stepIds).toContain("codex_auth");
    expect(stepIds).toContain("tmux_config");
    expect(stepIds).toContain("verify");
    // Full extras added
    expect(stepIds).toContain("jq_install");
    expect(stepIds).toContain("gh_install");
  });

  it("--dry-run --json exits 0 (plan-only, not a failure)", async () => {
    const deps = makeDeps();
    const program = new Command();
    program.addCommand(setupCommand(deps));

    const { exitCode } = await captureLogs(() =>
      program.parseAsync(["node", "rig", "setup", "--dry-run", "--json"]),
    );

    expect(exitCode).toBeUndefined(); // undefined means 0
  });

  it("--dry-run does not make mutating exec calls", async () => {
    const execSpy = vi.fn(() => "");
    const deps = makeDeps({ exec: execSpy });
    await runSetup(deps, { dryRun: true });
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("--dry-run on linux reports the macOS-only steps as skipped with the real run's reasons", async () => {
    const dry = await runSetup(makeDeps({ platform: "linux" }), { dryRun: true });
    const real = await runSetup(makeDeps({ platform: "linux", exec: (cmd: string) => {
      if (cmd === "tmux -V") return "tmux 3.4\n";
      throw new Error(`not found: ${cmd}`);
    } }), {});

    for (const id of ["brew"]) {
      const dryStep = dry.steps.find((s) => s.id === id);
      expect(dryStep?.status).toBe("skipped");
      expect(dryStep?.message).toBe(real.steps.find((s) => s.id === id)?.message);
    }
    expect(dry.steps.find((s) => s.id === "brew")?.message).toBe("Skipped: Homebrew setup path is only used on macOS.");
    expect(dry.steps.find((s) => s.id === "tmux_install")?.message).toBe("Dry run: tmux_install would be attempted.");
  });

  it("--dry-run on darwin still reports brew and herdr_install as would be attempted", async () => {
    const dry = await runSetup(makeDeps({ platform: "darwin" }), { dryRun: true });
    expect(dry.steps.find((s) => s.id === "brew")).toEqual({ id: "brew", status: "skipped", message: "Dry run: brew would be attempted." });
    expect(dry.steps.find((s) => s.id === "herdr_install")).toEqual({ id: "herdr_install", status: "skipped", message: "Dry run: would install Herdr with its own installer, a third-party script from herdr.dev that isn't pinned to a version (curl -fsSL https://herdr.dev/install.sh | sh), unless herdr is already installed. Skip it with --no-herdr." });
  });

  // A newcomer's walk: nothing said setup runs a third-party installer. The dry run says what it fetches, from where, and how to
  // skip it; a real run says so just before it runs it, and only when herdr isn't already installed.
  it("says it runs Herdr's third-party installer, from where, and how to skip it: in the dry run, and just before it runs", async () => {
    const dry = await runSetup(makeDeps({ platform: "linux" }), { dryRun: true });
    expect(dry.steps.find((s) => s.id === "herdr_install")?.message).toBe("Dry run: would install Herdr with its own installer, a third-party script from herdr.dev that isn't pinned to a version (curl -fsSL https://herdr.dev/install.sh | sh), unless herdr is already installed. Skip it with --no-herdr.");
    const said: string[] = [], ran: string[] = [];
    let installed = false;
    const deps = makeDeps({ platform: "linux", exec: (cmd: string) => {
      if (cmd.includes("herdr") && cmd.endsWith("--version")) { if (installed) return "herdr 0.9.5\n"; throw new Error("not found"); }
      if (cmd.includes("herdr.dev/install.sh")) { ran.push(said.length ? said[said.length - 1]! : "nothing said yet"); installed = true; return ""; }
      if (cmd === "tmux -V") return "tmux 3.4\n";
      if (cmd === "claude --version") return "2.1.101 (Claude Code)\n";
      if (cmd === "claude auth status") return "Authenticated\n";
      if (cmd === "codex --version") return "codex-cli 0.118.0\n";
      if (cmd === "codex login status") return "Logged in\n";
      return "";
    } });
    const real = await runSetup(deps, { notice: (line) => said.push(line) });
    expect(real.steps.find((s) => s.id === "herdr_install")?.status, JSON.stringify(real.steps.find((s) => s.id === "herdr_install"))).toBe("applied");
    expect(ran).toEqual(["herdr_install: running Herdr's own installer, a third-party script from herdr.dev that isn't pinned to a version (curl -fsSL https://herdr.dev/install.sh | sh); --no-herdr skips it"]);
  });

  it("core profile execution with all tools present returns pass/applied steps and ready=true", async () => {
    const writeSpy = vi.fn();
    const deps = makeDeps({ writeFile: writeSpy });
    const result = await runSetup(deps, {});

    expect(result.profile).toBe("core");
    expect(result.ready).toBe(true);

    const brew = result.steps.find((s) => s.id === "brew");
    expect(brew?.status).toBe("pass");

    const tmux = result.steps.find((s) => s.id === "tmux_install");
    expect(tmux?.status).toBe("pass");

    const herdr = result.steps.find((s) => s.id === "herdr_install");
    expect(herdr?.status).toBe("pass");

    const claudeInstall = result.steps.find((s) => s.id === "claude_install");
    expect(claudeInstall?.status).toBe("pass");

    const claudeAuth = result.steps.find((s) => s.id === "claude_auth");
    expect(claudeAuth?.status).toBe("pass");

    const codexInstall = result.steps.find((s) => s.id === "codex_install");
    expect(codexInstall?.status).toBe("pass");

    const codexAuth = result.steps.find((s) => s.id === "codex_auth");
    expect(codexAuth?.status).toBe("pass");

    const tmuxConfig = result.steps.find((s) => s.id === "tmux_config");
    expect(tmuxConfig?.status).toBe("applied");

    const verify = result.steps.find((s) => s.id === "verify");
    expect(verify?.status).toBe("pass");
  });

  describe("terminal.history_limit in the managed tmux block", () => {
    const BLOCK = (limit: number) => `# OpenRig managed block\nset -g mouse on\nset -g history-limit ${limit}\n# End # OpenRig managed block`;
    let dir: string;
    let envLimit: string | undefined;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "setup-history-limit-"));
      envLimit = process.env["OPENRIG_TERMINAL_HISTORY_LIMIT"];
      delete process.env["OPENRIG_TERMINAL_HISTORY_LIMIT"];
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
      if (envLimit === undefined) delete process.env["OPENRIG_TERMINAL_HISTORY_LIMIT"];
      else process.env["OPENRIG_TERMINAL_HISTORY_LIMIT"] = envLimit;
    });

    async function setupConf(store: ConfigStore, existing: string | null): Promise<{ conf: string; step: SetupStep | undefined }> {
      const writeSpy = vi.fn();
      const result = await runSetup(makeDeps({ readFile: (p) => (p.endsWith("/.tmux.conf") ? existing : null), writeFile: writeSpy, configStore: store }), {});
      const [, conf] = writeSpy.mock.calls.find(([p]) => String(p).endsWith("/.tmux.conf"))!;
      return { conf: String(conf), step: result.steps.find((s) => s.id === "tmux_config") };
    }

    it("keeps the default above the transcript window and small enough for a long-lived fleet", async () => {
      const { conf } = await setupConf(new ConfigStore(join(dir, "config.json")), null);
      const limit = Number(/^set -g history-limit (\d+)$/m.exec(conf)?.[1]);
      // Rotation captures the last 1000 rows (transcripts.lines default): history must hold them with margin.
      expect(limit).toBeGreaterThanOrEqual(2000);
      // tmux 3.4 at 90 panes x 50000 rows: 12.8 GB server heap and 250 ms/s of server CPU under the daemon's captures.
      expect(limit).toBeLessThanOrEqual(10000);
    });

    it("writes 10000 rows by default", async () => {
      const store = new ConfigStore(join(dir, "config.json"));
      expect(store.resolveWithSource("terminal.history_limit")).toMatchObject({ value: 10000, source: "default", defaultValue: 10000 });
      const { conf, step } = await setupConf(store, null);
      expect(conf).toBe(BLOCK(10000) + "\n");
      expect(step).toMatchObject({ status: "applied", message: expect.stringContaining("history-limit 10000") });
    });

    it("writes the configured value, from the config file or the environment", async () => {
      const store = new ConfigStore(join(dir, "config.json"));
      store.set("terminal.history_limit", "50000");
      expect((await setupConf(store, null)).conf).toBe(BLOCK(50000) + "\n");
      process.env["OPENRIG_TERMINAL_HISTORY_LIMIT"] = "20000";
      try {
        expect((await setupConf(store, null)).conf).toBe(BLOCK(20000) + "\n");
      } finally { delete process.env["OPENRIG_TERMINAL_HISTORY_LIMIT"]; }
    });

    it("rejects values that are not an integer in [2000, 1000000]", () => {
      const store = new ConfigStore(join(dir, "config.json"));
      for (const raw of ["0", "-5000", "1999", "1000001", "2.5", "10000rows", "many", ""]) {
        expect(() => store.set("terminal.history_limit", raw)).toThrow(/terminal\.history_limit/);
      }
      store.set("terminal.history_limit", "2000");
      store.set("terminal.history_limit", "1000000");
      expect(store.get("terminal.history_limit")).toBe(1000000);
    });

    it("rewrites the block in place on a rerun and leaves the user's override after it", async () => {
      const store = new ConfigStore(join(dir, "config.json"));
      const user = "set -g prefix C-a\n\n";
      const override = "\nset -g history-limit 75000\n";
      const first = (await setupConf(store, user + BLOCK(50000) + override)).conf;
      expect(first).toBe(user + BLOCK(10000) + override);
      store.set("terminal.history_limit", "30000");
      const { conf, step } = await setupConf(store, first);
      expect(conf).toBe(user + BLOCK(30000) + override);
      expect(conf.match(/^# OpenRig managed block$/gm)).toHaveLength(1);
      expect(step?.message).toBe("Updated OpenRig managed tmux config block (history-limit 30000).");
      // tmux applies the last `set -g history-limit`: the user's line after the block.
      expect([...conf.matchAll(/^set -g history-limit (\d+)$/gm)].at(-1)?.[1]).toBe("75000");
    });
  });

  // OPR.0.3.3.04.2 (AC-1): the ONE canonical ordered golden path over EXISTING
  // verbs (no mega-command), in sequence, with the durable doc reference.
  // An installing agent follows the person's own setup steps, else the rigs skill's step 2: setup points to them in three lines
  // instead of a second copy that drifts (a maintainers' decision). The manual path stays for a person at a terminal, in order, over
  // existing verbs only.
  it("AC-1: points an installing agent to the person's own steps or the rigs skill, and keeps the manual path's order", () => {
    const out = goldenPathNextSteps().join("\n");
    expect(out).toContain("Installing agent: if the person gave you their own setup steps (for example openrig.ai's setup.txt), keep following those, and don't describe this part.");
    expect(out).toContain("Otherwise, from here follow the rigs skill's step 2 (read its SKILL.md if your skill tool doesn't list rigs). It starts OpenRig, opens the view, and hands the person's goal to the operator with a return route.");
    expect(out).toContain("Don't describe these steps to the person.");
    expect(out).toContain("Check only selected logins");
    expect(out).toContain("rig context get reference/getting-started.md");
    const manual = out.slice(out.indexOf("Manual path (without the operator)"));
    const at = (t: string) => manual.indexOf(t);
    expect(at("rig daemon start")).toBeGreaterThan(-1);
    expect(at("rig status")).toBeGreaterThan(at("rig daemon start"));
    expect(at("rig terminal open saved:kernel")).toBeGreaterThan(at("rig status"));
    expect(at("rig up <team> --cwd . --plan")).toBeGreaterThan(at("rig terminal open saved:kernel"));
    expect(at("rig send dev-build@starter")).toBeGreaterThan(at("rig up <team> --cwd . --plan"));
    expect(at("rig workflow specs")).toBeGreaterThan(at("rig workspace doctor"));
    for (const name of ["starter", "workshop", "factory"]) expect(manual).toContain(name);
    expect(out).toContain("rig queue list --destination dev-build@starter");
    expect(out).not.toContain("first-project-claude");
    expect(out).not.toMatch(/rig (journey|onboarding)\b/);
    expect(out).not.toContain("rig workflow list");
  });

  it("doesn't repeat the rigs skill's steps: no plugin offer, view or handover walkthrough of its own, beyond the tail's one command", () => {
    const out = goldenPathNextSteps().join("\n");
    expect(out).not.toContain("offer its openrig plugin");
    expect(out).not.toContain("Show the person OpenRig");
    expect(out).not.toContain("start the rigs skill's background wait");
    expect(installingAgentReminderLines().join(" ")).not.toMatch(/offer the plugin/);
    // An agent may read only setup's tail, so the reminder still carries the handover command, not only a pointer.
    expect(installingAgentReminderLines().join(" ")).toContain("rig queue create --destination <it> --return-route auto");
  });

  it("ends on the installing agent's path, not the manual one, since an agent can read only setup's end (0.7.26 re-walk)", () => {
    const lines = goldenPathNextSteps();
    const out = lines.join("\n");
    // A C4 leg's agent ran `rig setup | tail -40`, followed the manual path's rig send, and lost the return route.
    expect(out).toMatch(/Manual path \(without the operator\)[^\n]*no return route/);
    const reminder = lines.slice(-installingAgentReminderLines().length).join(" ");
    expect(reminder).toContain("Installing agent: the person's own setup steps, else the rigs skill's step 2, are your path, not the manual one.");
    expect(reminder).toContain("read its SKILL.md with your file-read tool");
    expect(out.indexOf("Installing agent: the person's own setup steps")).toBeGreaterThan(out.indexOf("rig send dev-build@starter"));
  });

  it("prints the installing agent's reminder as setup's last lines, after the router line and the permission menu", async () => {
    // CodeRabbit on #4123: the router line and the menu printed after the golden path, so `rig setup | tail` missed the reminder.
    const program = new Command();
    program.addCommand(setupCommand(makeDeps()));
    const { logs } = await captureLogs(() => program.parseAsync(["node", "rig", "setup", "--dry-run"]));
    const out = logs.join("\n").split("\n");
    expect(out.filter((l) => l.trim()).slice(-installingAgentReminderLines().length)).toEqual(installingAgentReminderLines());
    const at = (s: string) => out.findIndex((l) => l.includes(s));
    const reminders = out.flatMap((l, i) => (l.includes("Installing agent: the person's own setup steps") ? [i] : []));
    expect(reminders).toHaveLength(2);
    // The route (the golden path, with its reminder) still comes before the router line and the menu; the repeat comes after.
    expect(reminders[0]).toBeLessThan(at("The one line OpenRig can add"));
    expect(at("The one line OpenRig can add")).toBeLessThan(at("Permission policy (optional"));
    expect(reminders[1]).toBeGreaterThan(at("Permission policy (optional"));
  });

  // After a per-user npm prefix, a login shell may not find rig. On bash, setup offers to add rig's folder to the login profile and
  // writes it only on the person's yes; otherwise it prints the line. A profile that already has it is left alone (a maintainers' decision).
  describe("offering rig's folder for the login shell", () => {
    const BIN = "/home/ada/.npm-global/bin";
    const LINE = `export PATH="${BIN}:$PATH"`;
    const run = async (opts: { shell?: string; files?: Record<string, string>; answer?: boolean | "no-ask"; unreadable?: boolean; unwritable?: boolean; otherInstall?: boolean | null; partial?: boolean; restoreFails?: boolean; brokenLink?: boolean; otherWriter?: boolean; savedBetween?: boolean; cutMidChar?: boolean }) => {
      const files: Record<string, string> = { ...(opts.files ?? {}) };
      const links = new Set(opts.brokenLink ? ["/home/ada/.profile"] : []);
      const said: string[] = [], asked: string[] = [];
      await offerLoginPath({ shell: opts.shell ?? "bash", home: "/home/ada", binDir: BIN,
        readFile: (p) => opts.unreadable ? null : files[p] ?? null,
        appendFile: (p, c) => {
          // A write that gets part of the line in before it fails (EFBIG under a file-size limit, say).
          // Another writer's line lands first (an editor saving the profile meanwhile).
          if (opts.otherWriter) files[p] = (files[p] ?? "") + "export EDITOR=vim\n";
          // An editor saving the profile after setup's snapshot and before its write.
          if (opts.savedBetween) files[p] = "# mine and more, saved again\n";
          // A write that stops inside a multibyte character: the read-back ends with one U+FFFD.
          if (opts.cutMidChar) { files[p] = (files[p] ?? "") + c.slice(0, c.indexOf("\u00e9")) + "\ufffd"; throw new Error("EFBIG: file too large"); }
          if (opts.partial) { files[p] = (files[p] ?? "") + c.slice(0, 8); throw new Error("EFBIG: file too large"); }
          if (opts.unwritable) throw new Error("EACCES: permission denied"); files[p] = (files[p] ?? "") + c;
        },
        // What was at the path before the append, without following a link: a broken link is there, though nothing reads.
        // An editor saving the profile after setup read it and before it measured it: the size is the saved file's.
        sizeBefore: (p) => opts.brokenLink ? "unknown" : p in files ? Buffer.byteLength(files[p]!) : "absent",
        readBytes: (p) => opts.unreadable || opts.brokenLink || !(p in files) ? null : Buffer.from(files[p]!),
        restore: (p, before) => {
          if (opts.restoreFails) throw new Error("EROFS");
          // As the daemon's own restore does: nothing there before (null, as an earlier restore was told) unlinks the path.
          if (before === "absent" || before === null) { links.delete(p); delete files[p]; }
          else if (typeof before === "number") files[p] = Buffer.from(files[p] ?? "").subarray(0, before).toString();
          else if (typeof before === "string") files[p] = before;
        },
        exists: (p) => p in files, say: (l) => said.push(l), ...(opts.otherInstall ? { sameInstall: false } : opts.otherInstall === null ? { sameInstall: null } : {}),
        ...(opts.answer === "no-ask" ? {} : { ask: async (q: string) => { asked.push(q); return opts.answer === true; } }) });
      return { files, said, asked, links };
    };
    it("asks once, in the person's words, naming the folder and the profile", async () => {
      const { asked } = await run({ answer: false });
      expect(asked).toEqual([`Your npm puts its programs in ${BIN}, which a new login shell won't find yet. Add it to /home/ada/.profile so rig works in new login shells (on a Linux desktop, after your next login)? (y/N)`]);
    });
    it("on a yes, adds the line to bash's login profile and says so", async () => {
      const { files, said } = await run({ answer: true, files: { "/home/ada/.bash_profile": "# mine\n" } });
      expect(files["/home/ada/.bash_profile"]).toBe(`# mine\n${LINE}\n`);
      expect(said).toEqual(["Added this line to /home/ada/.bash_profile:", `  ${LINE}`,
        "It takes effect in new login shells. To check that one finds rig and can start it (node too), run rig doctor in a new terminal."]);
    });
    // The profile is the person's own file: it's never rewritten, only appended to, and never touched when it can't be read.
    it("a profile that exists but can't be read is left alone: nothing asked or written, and the line printed", async () => {
      const { files, said, asked } = await run({ answer: true, unreadable: true, files: { "/home/ada/.profile": "# mine\n" } });
      expect(asked).toEqual([]);
      expect(files).toEqual({ "/home/ada/.profile": "# mine\n" });
      expect(said).toEqual(["Couldn't read /home/ada/.profile, so it wasn't changed. To add it yourself, put this line in it:", `  ${LINE}`]);
    });
    it("a write that fails after a yes says so and prints the line, instead of ending setup on an error", async () => {
      const { files, said } = await run({ answer: true, unwritable: true, files: { "/home/ada/.profile": "# mine\n" } });
      expect(files).toEqual({ "/home/ada/.profile": "# mine\n" });
      expect(said).toEqual(["Couldn't write /home/ada/.profile (EACCES: permission denied), so it wasn't changed. To add it yourself, put this line in it:", `  ${LINE}`]);
    });
    // I88Mh: a write that changed part of the profile before it failed puts the profile back as it was, and says it's unchanged
    // only once it reads back as it was; otherwise it says to check it.
    it("a write that fails partway puts the profile back, and says it's unchanged only when it reads so", async () => {
      const kept = await run({ answer: true, partial: true, files: { "/home/ada/.profile": "# mine\n" } });
      expect(kept.files).toEqual({ "/home/ada/.profile": "# mine\n" });
      expect(kept.said).toEqual(["Couldn't write /home/ada/.profile (EFBIG: file too large), so it wasn't changed. To add it yourself, put this line in it:", `  ${LINE}`]);
      const made = await run({ answer: true, partial: true });
      expect(made.files).toEqual({});
      const left = await run({ answer: true, partial: true, restoreFails: true, files: { "/home/ada/.profile": "# mine\n" } });
      expect(left.said).toEqual([`Couldn't write /home/ada/.profile (EFBIG: file too large), and its last line may be part of this one, starting "export PATH=": check the end of the file and remove it. To add it yourself, put this line in it:`, `  ${LINE}`]);
    });
    // A profile that's a broken link (a dotfiles link to a drive that isn't mounted) reads as nothing, but it's the person's
    // file: a failed write leaves the link where it was.
    it("a profile that's a broken link isn't written at all: the link stays, and setup prints the line", async () => {
      const { links, files, said } = await run({ answer: true, partial: true, brokenLink: true });
      expect([...links, files]).toEqual(["/home/ada/.profile", {}]);
      expect(said).toEqual(["Couldn't tell what /home/ada/.profile is (a link whose target can't be read), so it wasn't changed. To add it yourself, put this line in it:", `  ${LINE}`]);
    });
    // A rollback touches only what setup itself wrote: another writer's change meanwhile is kept, and setup says to check the file.
    it("a failed write after another writer changed the profile leaves both, and says to check it", async () => {
      const { files, said } = await run({ answer: true, partial: true, otherWriter: true, files: { "/home/ada/.profile": "# mine\n" } });
      expect(files["/home/ada/.profile"]).toBe(`# mine\nexport EDITOR=vim\n${LINE.slice(0, 8)}`);
      expect(said).toEqual([`Couldn't write /home/ada/.profile (EFBIG: file too large), and setup couldn't confirm the file holds only what it read and what it wrote (something else may have changed it meanwhile), so it left it as it is. Its last line may be part of this one, starting "export PATH=": check the end of the file and remove it. To add it yourself, put this line in it:`, `  ${LINE}`]);
    });
    // The rollback's offset must describe the same file the own-bytes check compared: a size measured after another save is
    // a different file, so it isn't cut.
    it("doesn't cut a profile saved again between setup's read and its write", async () => {
      const { files, said } = await run({ answer: true, partial: true, savedBetween: true, files: { "/home/ada/.profile": "# mine and more\n" } });
      expect(files["/home/ada/.profile"]).toBe(`# mine and more, saved again\n${LINE.slice(0, 8)}`);
      expect(said[0]).toContain("so it left it as it is");
    });
    // One byte snapshot decides the rollback: a write cut inside a multibyte character, and a profile that isn't UTF-8 text,
    // are both put back exactly.
    const bytesSeat = (initial: Buffer, bin: string, cutAfter: (added: Buffer) => number) => {
      const files: Record<string, Buffer> = { "/home/ada/.profile": initial };
      const said: string[] = [];
      const run = () => offerLoginPath({ shell: "bash", home: "/home/ada", binDir: bin,
        readFile: (p) => files[p]?.toString("utf-8") ?? null, readBytes: (p) => files[p] ?? null, exists: (p) => p in files,
        appendFile: (p, c) => { const added = Buffer.from(c); files[p] = Buffer.concat([files[p]!, added.subarray(0, cutAfter(added))]); throw new Error("EFBIG: file too large"); },
        sizeBefore: (p) => files[p]?.length ?? "absent", restore: (p, before) => { if (typeof before === "number") files[p] = files[p]!.subarray(0, before); },
        say: (l) => said.push(l), ask: async () => true });
      return { files, said, run };
    };
    it("rolls back a write cut inside a multibyte character", async () => {
      const seat = bytesSeat(Buffer.from("# mine\n"), "/home/ada/caf\u00e9/bin", (added) => added.indexOf(Buffer.from("\u00e9")) + 1);
      await seat.run();
      expect(seat.files["/home/ada/.profile"]).toEqual(Buffer.from("# mine\n"));
      expect(seat.said[0]).toContain("so it wasn't changed");
    });
    it("rolls back a profile that isn't UTF-8 text exactly", async () => {
      const latin1 = Buffer.from([0x23, 0x20, 0xe9, 0x74, 0xe9, 0x0a]); // "# ete" with an e-acute (0xe9) in Latin-1, not UTF-8
      const seat = bytesSeat(latin1, "/home/ada/.npm-global/bin", () => 8);
      await seat.run();
      expect(seat.files["/home/ada/.profile"]).toEqual(latin1);
      expect(seat.said[0]).toContain("so it wasn't changed");
    });
    // The separator follows the same observation as the rollback: a profile saved without its final newline after setup read
    // it as text still gets the line on a line of its own.
    it("decides the newline before the line from the byte snapshot", async () => {
      let wrote = "";
      await offerLoginPath({ shell: "bash", home: "/home/ada", binDir: BIN, readFile: () => "# mine\n", readBytes: () => Buffer.from("# mine"),
        appendFile: (_p, c) => { wrote = c; }, exists: () => true, sizeBefore: () => 6, restore: () => {}, say: () => {}, ask: async () => true });
      expect(wrote).toBe(`\n${LINE}\n`);
    });
    // An existing profile that can't be read as bytes has no rollback to fall back on: nothing is written.
    it("writes nothing to an existing profile it can't read as bytes", async () => {
      const said: string[] = []; let wrote = false;
      await offerLoginPath({ shell: "bash", home: "/home/ada", binDir: BIN, readFile: () => "# mine\n", readBytes: () => null,
        appendFile: () => { wrote = true; }, exists: () => true, sizeBefore: () => 7, restore: () => {}, say: (l) => said.push(l), ask: async () => true });
      expect(wrote).toBe(false);
      expect(said[0]).toBe("Couldn't read /home/ada/.bash_profile, so it wasn't changed. To add it yourself, put this line in it:");
    });
    // The folder written is the absolute one setup checked: a relative lookup result is made absolute from setup's folder.
    it("writes the absolute folder of a relative rig lookup", () => {
      expect(loginBinDir("node_modules/.bin/rig", "/home/ada/project")).toBe("/home/ada/project/node_modules/.bin");
      expect(loginBinDir("/home/ada/.npm-global/bin/rig", "/elsewhere")).toBe("/home/ada/.npm-global/bin");
    });
    // The words never quote the profile's own text (it can hold a secret), and a file the write created says so.
    it("a partial write's words quote none of the profile, and name a file the write created", async () => {
      const secret = `export API_KEY="${"s".repeat(40)}"`;
      const left = await run({ answer: true, partial: true, restoreFails: true, files: { "/home/ada/.profile": `${secret}\n` } });
      expect(left.said.join("\n")).not.toContain("API_KEY");
      const made = await run({ answer: true, partial: true, restoreFails: true });
      expect(made.said[0]).toBe("Couldn't write /home/ada/.profile (EFBIG: file too large), and it may now hold part of the line: it didn't exist before, so it can be removed. To add it yourself, put this line in it:");
    });
    it("on a yes, appends only the line, after a newline when the profile doesn't end with one", async () => {
      const { files } = await run({ answer: true, files: { "/home/ada/.profile": "# mine" } });
      expect(files["/home/ada/.profile"]).toBe(`# mine\n${LINE}\n`);
    });
    it("on a no, or with no way to ask, writes nothing and prints the line to add", async () => {
      for (const answer of [false, "no-ask"] as const) {
        const { files, said } = await run({ answer });
        expect(files).toEqual({});
        expect(said).toEqual(["To add it yourself, put this line in /home/ada/.profile:", `  ${LINE}`]);
      }
    });
    it("leaves a profile that already has the folder alone, and offers nothing on another shell yet", async () => {
      const has = await run({ answer: true, files: { "/home/ada/.profile": `export PATH="${BIN}:$PATH"\n` } });
      // Doctor still warns, so something else is missing (node's folder, say): setup says so rather than staying quiet.
      expect([has.asked, has.files["/home/ada/.profile"]]).toEqual([[], `export PATH="${BIN}:$PATH"\n`]);
      expect(has.said).toEqual([`/home/ada/.profile already puts ${BIN} on PATH, yet a login shell still can't find or start rig: rig doctor's fix says what's missing (node's folder, say).`]);
      const zsh = await run({ shell: "zsh", answer: true });
      expect([zsh.asked, zsh.said, zsh.files]).toEqual([[], [], {}]);
    });
    // Only an active PATH entry naming this exact folder counts as already there: a commented-out line, or a folder that
    // only starts with this one's name, doesn't.
    // I88Mf: another variable naming it, or a comment after a PATH line, isn't a PATH entry either.
    it.each([[`# export PATH="${BIN}:$PATH"\n`], [`export PATH="${BIN}-old:$PATH"\n`], [`MANPATH="${BIN}"\n`], [`export PATH="$PATH" # ${BIN}\n`],
      [`echo PATH=${BIN}\n`]])("still offers when the profile only mentions it: %j", async (profile) => {
      const { asked } = await run({ answer: false, files: { "/home/ada/.profile": profile } });
      expect(asked).toHaveLength(1);
    });
    // A PATH set for one command (`PATH=… cmd …`), or a line left unfinished, isn't a PATH entry: the offer stays.
    it.each([[`PATH=/usr/bin some-command ${BIN}\n`], [`export PATH="${BIN}\n`]])("still offers for a command-scoped or unfinished line: %j", async (profile) => {
      const { asked } = await run({ answer: false, files: { "/home/ada/.profile": profile } });
      expect(asked).toHaveLength(1);
    });
    // The line setup writes escapes $, `, " and \ in the folder: it's recognized as already there, as is a plain quoted spelling.
    it("recognizes the escaped folder spelling it writes, and a plain quoted one", async () => {
      for (const profile of ['export PATH="/home/ada/a\\$b/bin:$PATH"\n', "PATH='/home/ada/a$b/bin':$PATH\n", 'PATH="/a b:/home/ada/a\\$b/bin:$PATH"\n',
        "PATH=/home/ada/a\\$b/bin:$PATH\n"]) {
        const said: string[] = [], asked: string[] = [];
        await offerLoginPath({ shell: "bash", home: "/home/ada", binDir: "/home/ada/a$b/bin", readFile: () => profile, appendFile: () => { throw new Error("no write"); },
          exists: () => true, say: (l) => said.push(l), ask: async (q) => { asked.push(q); return false; } });
        expect(asked, profile).toEqual([]);
        expect(said[0], profile).toContain("already puts /home/ada/a$b/bin on PATH");
      }
    });
    // Inside single quotes bash keeps a backslash, so the escaped spelling there names another folder: the offer stays.
    it("doesn't count an escaped spelling inside single quotes", async () => {
      const asked: string[] = [];
      await offerLoginPath({ shell: "bash", home: "/home/ada", binDir: "/home/ada/a$b/bin", readFile: () => "PATH='/home/ada/a\\$b/bin':$PATH\n",
        appendFile: () => {}, exists: () => true, say: () => {}, ask: async (q) => { asked.push(q); return false; } });
      expect(asked).toHaveLength(1);
    });
    it.each([[`PATH="${BIN}:$PATH"\n`], [`export PATH=${BIN}:$PATH\n`], [`  export PATH="$HOME/x:${BIN}" # mine\n`], [`PATH+=":${BIN}"\n`]])(
      "counts an active PATH assignment naming it: %j", async (profile) => {
      const { asked } = await run({ answer: false, files: { "/home/ada/.profile": profile } });
      expect(asked).toHaveLength(0);
    });
    // The rig this terminal finds isn't the install that's running (rig setup run by another path): its folder isn't the one
    // to add, so nothing is asked or written, and doctor's own fix names the right one.
    it("offers nothing when the rig on PATH isn't the install that's running", async () => {
      const { asked, said, files } = await run({ answer: true, otherInstall: true });
      expect([asked, files]).toEqual([[], {}]);
      expect(said).toEqual([`The rig this terminal finds (${BIN}) isn't the one running this setup, so no profile change is offered. rig doctor's fix names the folder to add.`]);
    });
    // Review body (re-read the profile): a writer that appends without a newline while the question waits doesn't join the line.
    it("re-reads the profile after the yes, so the line starts on its own line", async () => {
      const files: Record<string, string> = { "/home/ada/.profile": "# mine\n" };
      await offerLoginPath({ shell: "bash", home: "/home/ada", binDir: BIN, readFile: (p) => files[p] ?? null,
        appendFile: (p, c) => { files[p] = (files[p] ?? "") + c; }, exists: (p) => p in files, say: () => {},
        ask: async () => { files["/home/ada/.profile"] += "export EDITOR=vim"; return true; } });
      expect(files["/home/ada/.profile"]).toBe(`# mine\nexport EDITOR=vim\n${LINE}\n`);
    });
    // I5y6D: when setup can't tell whether the rig on PATH is the running install, it says it couldn't tell, not that they differ.
    it("an install it can't compare reads unknown: nothing offered or written, and it says it couldn't tell", async () => {
      const { asked, said, files } = await run({ answer: true, otherInstall: null });
      expect([asked, files]).toEqual([[], {}]);
      expect(said).toEqual([`Setup couldn't tell whether the rig this terminal finds (${BIN}) is the one running this setup, so no profile change is offered. rig doctor's fix names the folder to add.`]);
    });
    it("compares the rig on PATH with the running install: the same, another, or unknown when either can't be read", () => {
      const pkgs: Record<string, string> = { "/a/lib/node_modules/@openrig/cli/package.json": JSON.stringify({ name: "@openrig/cli" }),
        "/b/lib/node_modules/@openrig/cli/package.json": JSON.stringify({ name: "@openrig/cli" }) };
      const read = (p: string) => pkgs[p] ?? null;
      const real = (p: string) => p.replace("/bin/rig", "/lib/node_modules/@openrig/cli/dist/rig.js");
      const own = "/a/lib/node_modules/@openrig/cli/dist";
      expect(sameInstallOf(own, "/a/bin/rig", read, real)).toBe(true);
      expect(sameInstallOf(own, "/b/bin/rig", read, real)).toBe(false);
      expect(sameInstallOf(own, "/c/bin/rig", read, real)).toBe(null);
      expect(sameInstallOf("/nowhere", "/a/bin/rig", read, real)).toBe(null);
      expect(sameInstallOf(own, "/a/bin/rig", read, () => { throw new Error("ENOENT"); })).toBe(null);
    });
    // Ctrl-D at the question is a no: setup prints the line and goes on. Any other failure still stops it.
    it("a cancelled question (Ctrl-D) reads as no; another failure still throws", async () => {
      expect(await answerYes(async () => { throw Object.assign(new Error("Aborted with Ctrl+D"), { name: "AbortError", code: "ABORT_ERR" }); })).toBe(false);
      await expect(answerYes(async () => { throw new Error("EIO"); })).rejects.toThrow("EIO");
      expect(await answerYes(async () => " Yes ")).toBe(true);
    });

    it("bash's login profile is .bash_profile, else .bash_login, else .profile", () => {
      expect(bashLoginProfile("/h", (p) => p === "/h/.bash_login")).toBe("/h/.bash_login");
      expect(bashLoginProfile("/h", (p) => p === "/h/.bash_profile" || p === "/h/.bash_login")).toBe("/h/.bash_profile");
      expect(bashLoginProfile("/h", () => false)).toBe("/h/.profile");
    });
  });

  it("fails setup honestly when tmux is installed but the default control socket is unhealthy", async () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "herdr --version") return "herdr 0.9.3\n";
        if (cmd === "brew --version") return "Homebrew 4.0\n";
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "tmux list-sessions") throw new Error("server exited unexpectedly");
        if (cmd === "cmux capabilities --json") return '{"capabilities":[]}\n';
        if (cmd === "cmux --help") return "cmux help\n";
        if (cmd === "claude --version") return "2.1.101 (Claude Code)\n";
        if (cmd === "claude auth status") return "Authenticated\n";
        if (cmd === "codex --version") return "codex-cli 0.118.0\n";
        if (cmd === "codex login status") return "Logged in\n";
        return "";
      },
    });

    const result = await runSetup(deps, {});

    const tmux = result.steps.find((s) => s.id === "tmux_install");
    expect(tmux?.status).toBe("fail");
    expect(tmux?.message).toContain("control socket");
    expect(tmux?.reason).toContain("server exited unexpectedly");
    expect(tmux?.fixHint).toContain("restart the default tmux server");
    expect(result.ready).toBe(false);
  });

  it("#980: the tmux step fails with the fix when tmux's server exits on capture-pane -p", async () => {
    const base = makeDeps();
    const result = await runSetup(makeDeps({ exec: (cmd: string) => {
      if (cmd.includes("capture-pane -p")) throw new Error("server exited unexpectedly");
      if (cmd === "tmux -V") return "tmux next-3.4\n";
      return base.exec(cmd);
    } }), {});
    const tmux = result.steps.find((s) => s.id === "tmux_install");
    expect(tmux).toMatchObject({ status: "fail", message: expect.stringContaining("can't capture a pane") });
    expect(tmux?.reason).toContain("#980");
    expect(tmux?.fixHint).toMatch(/first on your PATH/);
    expect(result.ready).toBe(false);
  });

  it("full profile extends core with jq_install and gh_install", async () => {
    const deps = makeDeps();
    const result = await runSetup(deps, { full: true });

    expect(result.profile).toBe("full");
    const stepIds = result.steps.map((s) => s.id);
    // Core steps present
    expect(stepIds).toContain("brew");
    expect(stepIds).toContain("tmux_install");
    // Full extras present
    expect(stepIds).toContain("jq_install");
    expect(stepIds).toContain("gh_install");

    const jq = result.steps.find((s) => s.id === "jq_install");
    expect(jq?.status).toBe("pass");
    const gh = result.steps.find((s) => s.id === "gh_install");
    expect(gh?.status).toBe("pass");
  });

  it("installs missing Claude Code with npm and verifies auth", async () => {
    let claudeInstalled = false;
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "herdr --version") return "herdr 0.9.3\n";
        if (cmd === "brew --version") return "Homebrew 4.0\n";
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "cmux capabilities --json") return '{"capabilities":[]}\n';
        if (cmd === "claude --version") {
          if (claudeInstalled) return "2.1.101 (Claude Code)\n";
          throw new Error("command not found: claude");
        }
        if (cmd === "npm install -g @anthropic-ai/claude-code") {
          claudeInstalled = true;
          return "installed claude\n";
        }
        if (cmd === "claude auth status") return "Authenticated\n";
        if (cmd === "codex --version") return "codex-cli 0.118.0\n";
        if (cmd === "codex login status") return "Logged in\n";
        return "";
      },
    });

    const result = await runSetup(deps, {});

    const claudeInstall = result.steps.find((s) => s.id === "claude_install");
    expect(claudeInstall?.status).toBe("applied");

    const claudeAuth = result.steps.find((s) => s.id === "claude_auth");
    expect(claudeAuth?.status).toBe("pass");
  });

  it("fails setup honestly when Codex is installed but not logged in", async () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "herdr --version") return "herdr 0.9.3\n";
        if (cmd === "brew --version") return "Homebrew 4.0\n";
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "cmux capabilities --json") return '{"capabilities":[]}\n';
        if (cmd === "claude --version") return "2.1.101 (Claude Code)\n";
        if (cmd === "claude auth status") return "Authenticated\n";
        if (cmd === "codex --version") return "codex-cli 0.118.0\n";
        if (cmd === "codex login status") throw new Error("not logged in");
        return "";
      },
    });

    const result = await runSetup(deps, {});

    const codexAuth = result.steps.find((s) => s.id === "codex_auth");
    expect(codexAuth?.status).toBe("fail");
    expect(result.ready).toBe(false);
  });

  it("does not fail Linux setup just because Homebrew is unavailable", async () => {
    const deps = makeDeps({
      platform: "linux",
      exec: (cmd: string) => {
        if (cmd === "herdr --version") return "herdr 0.9.3\n";
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "tmux list-sessions") return "";
        if (cmd === "cmux capabilities --json") throw new Error("not found");
        if (cmd === "cmux --help") throw new Error("not found");
        if (cmd === "claude --version") return "2.1.101 (Claude Code)\n";
        if (cmd === "claude auth status") return "Authenticated\n";
        if (cmd === "codex --version") return "codex-cli 0.118.0\n";
        if (cmd === "codex login status") return "Logged in\n";
        throw new Error(`unexpected: ${cmd}`);
      },
    });

    const result = await runSetup(deps, {});

    const brew = result.steps.find((s) => s.id === "brew");
    expect(brew?.status).toBe("skipped");
    expect(result.ready).toBe(true);
  });

  it("brew failure does not crash — later brew-dependent steps are skipped honestly", async () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "herdr --version") return "herdr 0.9.3\n";
        if (cmd === "brew --version") throw new Error("command not found: brew");
        if (cmd === "tmux -V") throw new Error("command not found: tmux");
        if (cmd === "tmux list-sessions") throw new Error("command not found: tmux");
        if (cmd === "cmux capabilities --json") throw new Error("not found");
        if (cmd === "cmux --help") throw new Error("not found");
        throw new Error(`unexpected: ${cmd}`);
      },
    });
    const result = await runSetup(deps, {});

    expect(result.ready).toBe(false);

    const brew = result.steps.find((s) => s.id === "brew");
    expect(brew?.status).toBe("fail");

    const tmux = result.steps.find((s) => s.id === "tmux_install");
    expect(tmux?.status).toBe("skipped");

    const herdr = result.steps.find((s) => s.id === "herdr_install");
    expect(herdr?.status).toBe("pass");

    // verify step should reflect the failures
    const verify = result.steps.find((s) => s.id === "verify");
    expect(verify?.status).toBe("warn");
  });

  it("result includes verification section with real doctor check names including async cmux_daemon", async () => {
    const deps = makeDeps();
    const doctorDeps: DoctorDeps = {
      exists: () => true,
      baseDir: "/install/cli/dist",
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "cmux capabilities --json") return '{"capabilities":["surface.focus"]}\n';
        if (cmd === "cmux --help") return "cmux help\n";
        return "";
      },
      checkPort: async () => true,
      configStore: { resolve: () => ({ daemon: { port: 7433, host: "127.0.0.1" }, db: { path: "/tmp/openrig/openrig.sqlite" }, transcripts: { enabled: true, path: "/tmp/openrig/transcripts" } }) },
      platform: "darwin",
      readFile: () => null,
      mkdirp: () => {},
      checkWritable: () => {},
      fetch: async () => { throw new Error("ECONNREFUSED"); },
    };

    const result = await runSetup(deps, { doctorDeps });

    // verification section must exist
    expect(result.verification).toBeDefined();
    expect(Array.isArray(result.verification!.checks)).toBe(true);

    const checkNames = result.verification!.checks.map((c) => c.name);
    // Must include real doctor check names
    expect(checkNames).toContain("node_version");
    expect(checkNames).toContain("tmux");
    expect(checkNames).toContain("cmux_shell");
    // Must include async doctor check (cmux_daemon resolved)
    expect(checkNames).toContain("cmux_daemon");

    // cmux_daemon should be skipped (daemon not reachable)
    const cmuxDaemon = result.verification!.checks.find((c) => c.name === "cmux_daemon");
    expect(cmuxDaemon?.status).toBe("skipped");

    // Doctor statuses used as-is, not renamed
    const nodeCheck = result.verification!.checks.find((c) => c.name === "node_version");
    expect(["pass", "warn", "fail", "skipped"]).toContain(nodeCheck?.status);
  });

  it("non-dry-run results include the same structured runtime config disclosure", async () => {
    const deps = makeDeps();

    const result = await runSetup(deps, {});

    expectRuntimeConfigDisclosure(result);
  });

  it("ready is false only when setup steps or verification checks have fail status", async () => {
    // All tools present, all doctor checks pass
    const deps = makeDeps();
    const doctorDeps: DoctorDeps = {
      exists: () => true,
      baseDir: "/install/cli/dist",
      exec: (cmd: string) => {
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "cmux capabilities --json") return '{"capabilities":["surface.focus"]}\n';
        if (cmd === "cmux --help") return "cmux help\n";
        return "";
      },
      checkPort: async () => true,
      configStore: { resolve: () => ({ daemon: { port: 7433, host: "127.0.0.1" }, db: { path: "/tmp/openrig/openrig.sqlite" }, transcripts: { enabled: true, path: "/tmp/openrig/transcripts" } }) },
      platform: "darwin",
      readFile: () => null,
      mkdirp: () => {},
      checkWritable: () => {},
      fetch: async () => { throw new Error("ECONNREFUSED"); },
    };

    const result = await runSetup(deps, { doctorDeps });

    // No fail statuses in steps or verification -> ready=true
    expect(result.ready).toBe(true);

    // warn/skipped alone do not flip ready to false
    const hasWarnOrSkipped = [
      ...result.steps,
      ...(result.verification?.checks ?? []),
    ].some((c) => c.status === "warn" || c.status === "skipped");
    // cmux_daemon is skipped, so this should be true
    expect(hasWarnOrSkipped).toBe(true);
    // But ready is still true
    expect(result.ready).toBe(true);
  });

  it("tmux install failure returns structured fail, does not crash setup", async () => {
    const deps = makeDeps({
      exec: (cmd: string) => {
        if (cmd === "herdr --version") return "herdr 0.9.3\n";
        if (cmd === "brew --version") return "Homebrew 4.0\n";
        if (cmd === "tmux -V") throw Object.assign(new Error("Command failed: tmux -V\n/bin/sh: 1: tmux: not found"), { status: 127 });
        if (cmd === "brew install tmux") throw new Error("brew install failed");
        if (cmd === "cmux capabilities --json") return '{"capabilities":[]}\n';
        return "";
      },
    });
    const result = await runSetup(deps, {});

    const tmux = result.steps.find((s) => s.id === "tmux_install");
    expect(tmux?.status).toBe("fail");
    expect(result.ready).toBe(false);

    // Other steps still attempted
    const herdr = result.steps.find((s) => s.id === "herdr_install");
    expect(herdr).toBeDefined();
    expect(herdr?.status).toBe("pass");
  });

  it("doesn't install tmux when this shell was refused permission to run it (a sandbox), and says so", async () => {
    const execs: string[] = [];
    const deps = makeDeps({
      platform: "linux",
      exec: (cmd: string) => {
        execs.push(cmd);
        if (cmd === "herdr --version") return "herdr 0.9.3\n";
        if (cmd === "brew --version") return "Homebrew 4.0\n";
        if (cmd === "tmux -V") throw Object.assign(new Error("spawnSync /bin/sh EPERM"), { code: "EPERM" });
        if (cmd === "cmux capabilities --json") return '{"capabilities":[]}\n';
        return "";
      },
    });
    const result = await runSetup(deps, {});

    const tmux = result.steps.find((s) => s.id === "tmux_install");
    expect(tmux?.status).toBe("fail");
    expect(tmux?.message).toBe("tmux couldn't be run from this shell (spawnSync /bin/sh EPERM).");
    expect(tmux?.fixHint).toContain("command -v tmux");
    expect(execs).not.toContain("brew install tmux");
  });

  // #4028 review X-F1: only evidence that tmux is missing reads as not installed. A version check that timed out (setup's
  // runner allows 30 s) says nothing either way.
  it("doesn't install tmux, or call it missing, when its version check timed out, and keeps the check's detail", async () => {
    const execs: string[] = [];
    const deps = makeDeps({
      exec: (cmd: string) => {
        execs.push(cmd);
        if (cmd === "herdr --version") return "herdr 0.9.3\n";
        if (cmd === "brew --version") return "Homebrew 4.0\n";
        if (cmd === "tmux -V") throw Object.assign(new Error("spawnSync /bin/sh ETIMEDOUT"), { code: "ETIMEDOUT", signal: "SIGTERM" });
        if (cmd === "cmux capabilities --json") return '{"capabilities":[]}\n';
        return "";
      },
    });
    const result = await runSetup(deps, {});

    const tmux = result.steps.find((s) => s.id === "tmux_install");
    expect(tmux?.status).toBe("fail");
    expect(tmux?.message).toBe("tmux's version check couldn't be completed (spawnSync /bin/sh ETIMEDOUT).");
    expect(tmux?.message).not.toMatch(/not found|isn't installed/);
    expect(execs).not.toContain("brew install tmux");
  });

  it("uses the extended timeout budget for npm runtime installs", async () => {
    const seenTimeouts = new Map<string, number | undefined>();
    let claudeInstalled = false;
    let codexInstalled = false;
    const deps = makeDeps({
      exec: (cmd: string, opts?: { timeoutMs?: number }) => {
        if (cmd === "herdr --version") return "herdr 0.9.3\n";
        if (cmd === "brew --version") return "Homebrew 4.0\n";
        if (cmd === "tmux -V") return "tmux 3.4\n";
        if (cmd === "tmux list-sessions") return "";
        if (cmd === "cmux capabilities --json") return '{"capabilities":[]}\n';
        if (cmd === "claude --version") {
          if (claudeInstalled) return "2.1.101 (Claude Code)\n";
          throw new Error("command not found: claude");
        }
        if (cmd === "npm install -g @anthropic-ai/claude-code") {
          seenTimeouts.set(cmd, opts?.timeoutMs);
          claudeInstalled = true;
          return "installed claude\n";
        }
        if (cmd === "claude auth status") return "Authenticated\n";
        if (cmd === "codex --version") {
          if (codexInstalled) return "codex-cli 0.118.0\n";
          throw new Error("command not found: codex");
        }
        if (cmd === "npm install -g @openai/codex") {
          seenTimeouts.set(cmd, opts?.timeoutMs);
          codexInstalled = true;
          return "installed codex\n";
        }
        if (cmd === "codex login status") return "Logged in\n";
        throw new Error(`unexpected: ${cmd}`);
      },
    });

    const result = await runSetup(deps, {});

    expect(result.ready).toBe(true);
    expect(seenTimeouts.get("npm install -g @anthropic-ai/claude-code")).toBe(300000);
    expect(seenTimeouts.get("npm install -g @openai/codex")).toBe(300000);
  });
});

// Slice-03 Lane B (0.4.8) onboarding RECORD path. RULING-C b4913ed4: the v1 menu EDITS/RECORDS into
// an EXISTING spec only (chosen -> permission_policy: builtin:<name>; deliberate-none ->
// permission_policy: none); NEW INSTALL = no spec = NOTHING WRITTEN = floor by absence. Persistence =
// the RigSpec permission_policy ONLY (P6 fence). Invariants: P3 write-on-explicit-selection-ONLY,
// P1 no absent->deliberate_none upgrade, P2 honest render.
describe("rig setup --policy (onboarding record)", () => {
  const SPEC = "/tmp/onboard-demo/rig.yaml";
  const BASE_SPEC = 'version: "1"\nname: demo-rig\npods: []\nedges: []\n';

  function specDeps(initial: string | null, sink: Record<string, string>): SetupDeps {
    return makeDeps({
      readFile: (p: string) => (p === SPEC ? (p in sink ? sink[p] : initial) : null),
      exists: (p: string) => p === SPEC && (initial !== null || p in sink),
      writeFile: (p: string, c: string) => { sink[p] = c; },
    });
  }

  it("--policy standard records permission_policy: builtin:standard into the existing spec (chosen builtin), least-destructively", async () => {
    const sink: Record<string, string> = {};
    const deps = specDeps(BASE_SPEC, sink);

    const result = await runSetup(deps, { policy: "standard", specPath: SPEC });

    const step = result.steps.find((s) => s.id === "policy_record");
    expect(step?.status).toBe("applied");
    expect(sink[SPEC]).toBeDefined();
    const parsed = parseYaml(sink[SPEC]!) as Record<string, unknown>;
    expect(parsed["permission_policy"]).toBe("builtin:standard");
    // least-destructive: all other keys survive the record.
    expect(parsed["name"]).toBe("demo-rig");
    expect(parsed["version"]).toBe("1");
    expect(parsed["pods"]).toEqual([]);
  });

  it("least-destructive record: preserves comment text/order/quoting/structure, appending ONLY the permission_policy line", async () => {
    const sink: Record<string, string> = {};
    // DISCRIMINATING fixture — a commented, hand-authored-style spec. A parse+serialize round-trip
    // (the pre-revision impl) DROPS every comment here, so this pin is RED against that impl BY
    // CONSTRUCTION; a comment-preserving edit reproduces the file byte-for-byte plus the one new line.
    // SCOPE (honest API limit, probed at the lib): parseDocument preserves comment TEXT, key ORDER,
    // QUOTING, and STRUCTURE — but pre-`#` padding may NORMALIZE (e.g. multiple spaces -> one). This
    // fixture uses single-space padding (parseDocument's fixed point) so the byte-equality is exact;
    // the claim is scoped accordingly, not "every byte of arbitrary formatting survives".
    const commented =
      "# hand-authored: do not clobber\n" +
      'version: "1"\n' +
      "name: demo-rig # the rig name\n" +
      "pods: [] # no pods yet\n" +
      "edges: []\n";
    const deps = specDeps(commented, sink);

    await runSetup(deps, { policy: "standard", specPath: SPEC });

    const written = sink[SPEC]!;
    // Everything survives byte-for-byte; the ONLY delta is the appended permission_policy line.
    expect(written).toBe(commented + "permission_policy: builtin:standard\n");
  });

  it("maps each chosen built-in name to its builtin:<name> ref", async () => {
    for (const name of ["locked", "standard", "open", "yolo"] as const) {
      const sink: Record<string, string> = {};
      const deps = specDeps(BASE_SPEC, sink);
      await runSetup(deps, { policy: name, specPath: SPEC });
      const parsed = parseYaml(sink[SPEC]!) as Record<string, unknown>;
      expect(parsed["permission_policy"]).toBe(`builtin:${name}`);
    }
  });

  it("--policy none records the deliberate-none value permission_policy: none (the WRITE is base-testable; the PARSE round-trip is cross-lane)", async () => {
    const sink: Record<string, string> = {};
    const deps = specDeps(BASE_SPEC, sink);

    const result = await runSetup(deps, { policy: "none", specPath: SPEC });

    const step = result.steps.find((s) => s.id === "policy_record");
    expect(step?.status).toBe("applied");
    const parsed = parseYaml(sink[SPEC]!) as Record<string, unknown>;
    // Deliberate-none is the EXPLICIT recorded value (origin deliberate_none), NOT absence.
    expect(parsed["permission_policy"]).toBe("none");
  });

  it("P3 + anchor 1: NO --policy => NO policy_record step, NO spec write (bare setup byte-unchanged)", async () => {
    const sink: Record<string, string> = {};
    const deps = specDeps(BASE_SPEC, sink);

    const result = await runSetup(deps, {});

    expect(result.steps.find((s) => s.id === "policy_record")).toBeUndefined();
    // Nothing recorded into the spec on the skip/no-selection path.
    expect(sink[SPEC]).toBeUndefined();
  });

  it("P1 + RULING-C: --policy with NO resolvable existing spec records NOTHING (fail step, no phantom write)", async () => {
    const sink: Record<string, string> = {};
    // No spec present anywhere: readFile null, exists false.
    const deps = specDeps(null, sink);

    const result = await runSetup(deps, { policy: "standard", specPath: SPEC });

    const step = result.steps.find((s) => s.id === "policy_record");
    expect(step?.status).toBe("fail");
    expect(sink[SPEC]).toBeUndefined();
    // A record failure must not silently pass as ready.
    expect(result.ready).toBe(false);
  });

  it("rejects an unknown --policy name, records NOTHING", async () => {
    const sink: Record<string, string> = {};
    const deps = specDeps(BASE_SPEC, sink);

    const result = await runSetup(deps, { policy: "bananas" as never, specPath: SPEC });

    const step = result.steps.find((s) => s.id === "policy_record");
    expect(step?.status).toBe("fail");
    // The rejection surfaces the valid set to the operator (message + reason are what they see).
    expect(`${step?.message ?? ""} ${step?.reason ?? ""}`).toMatch(/locked, standard, open, yolo, auto, none/);
    expect(sink[SPEC]).toBeUndefined();
  });

  it("re-recording overwrites a prior permission_policy in place (no duplication)", async () => {
    const sink: Record<string, string> = {};
    const deps = specDeps('version: "1"\nname: demo-rig\npermission_policy: builtin:locked\npods: []\nedges: []\n', sink);

    await runSetup(deps, { policy: "open", specPath: SPEC });

    const written = sink[SPEC]!;
    const parsed = parseYaml(written) as Record<string, unknown>;
    expect(parsed["permission_policy"]).toBe("builtin:open");
    // exactly one permission_policy key in the serialized form.
    expect(written.match(/permission_policy:/g)?.length).toBe(1);
  });

  it("wires --policy and --spec options on the setup command", () => {
    const cmd = setupCommand(makeDeps());
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain("--policy");
    expect(longs).toContain("--spec");
  });

  // CONVERGED @tip 909c33e2 — Lane A's amendment (05931d33, ruled form 5f37e40f) activated
  // `permission_policy: none` as the recorded deliberate_none choice. The cross-lane round-trip is
  // realized at the SANCTIONED ALTITUDE SPLIT (pre-approved by acting-orch), keeping the P6 fence the
  // QA verified — the CLI never imports the daemon:
  //   - CLI WRITE half (asserted here): `--policy none` emits the ruled deliberate_none token
  //     `permission_policy: none` (not a builtin: ref, not an absent field).
  //   - daemon PARSE half: that exact form resolves to origin=deliberate_none, floor==absent, and
  //     NEVER reads a file — proven in packages/daemon/test/deliberate-none-amendment.test.ts.
  // Forcing the parse assertion into this CLI file would require a daemon import — exactly the P6
  // breach the split avoids.
  it("cross-lane round-trip WRITE half: --policy none emits the ruled deliberate_none token (parse half proven daemon-side)", async () => {
    const sink: Record<string, string> = {};
    const deps = specDeps(BASE_SPEC, sink);

    await runSetup(deps, { policy: "none", specPath: SPEC });

    expect(sink[SPEC]).toContain("permission_policy: none\n");
    const parsed = parseYaml(sink[SPEC]!) as Record<string, unknown>;
    expect(parsed["permission_policy"]).toBe("none");
  });
});

// Slice-03 Lane B onboarding MENU COPY. The 0.4.8 lineage has NO TUI, so the "menu" is calm-register
// narrative text presenting the choice. Copy is FROZEN (MENU-COPY-FROZEN-2026-08-04, founder-picked):
// verbatim labels, no "Operator" in copy, exact deliberate-none + skip-line phrasing, NO pre-selected
// default, Standard carries the ⭐ recommendation marker. P2: the render is honest (three-way).
describe("rig setup permission-policy menu copy (frozen)", () => {
  it("renders the frozen top-level labels verbatim", () => {
    const out = permissionPolicyMenuLines().join("\n");
    expect(out).toContain("Policy Mode");
    expect(out).toContain("YOLO Mode");
  });

  it("renders the deliberate-none and skip-line copy with the team default", () => {
    const out = permissionPolicyMenuLines().join("\n");
    expect(out).toContain("No policy — deliberate choice (recorded): the floor, without the team allowances");
    expect(out).toContain("If you skip: nothing is recorded; team seats launch with the team default unless a seat choice or named Codex profile applies");
    expect(out).toContain("Yes / No — keep the team default.");
    expect(out).not.toContain("keep prompts");
  });

  it("marks Standard with the ⭐ recommendation marker and pre-selects nothing", () => {
    const lines = permissionPolicyMenuLines();
    const standardLine = lines.find((l) => l.includes("Standard"));
    expect(standardLine).toBeDefined();
    expect(standardLine!).toContain("⭐");
    // NO pre-selected default (the ⭐ is a recommendation, not a selection).
    expect(permissionPolicyMenuLines().join("\n")).not.toMatch(/\(default\)|\[selected\]|pre-selected/i);
  });

  it("never names 'Operator' in the copy (YOLO Mode is the user-facing label)", () => {
    expect(permissionPolicyMenuLines().join("\n")).not.toContain("Operator");
  });

  it("holds the calm register — no editorializing / founder-internal wording", () => {
    const out = permissionPolicyMenuLines().join("\n").toLowerCase();
    for (const banned of ["treacherous", "dangerous", "yolo mode is reckless", "footgun"]) {
      expect(out).not.toContain(banned);
    }
  });
});

// Issue #194 — a Codex provider that does not use an OpenAI login.
describe("codex_auth — provider-aware Codex readiness (#194)", () => {
  const CODEX_HOME = "/synthetic/codex-cli-home";
  const BEDROCK_CONFIG = [
    'model_provider = "bedrock-runtime-us"',
    "",
    "[model_providers.bedrock-runtime-us]",
    'name = "Amazon Bedrock Runtime"',
    'env_key = "AWS_BEARER_TOKEN_BEDROCK"',
    'wire_api = "responses"',
    "requires_openai_auth = false",
    "",
  ].join("\n");
  const TOKEN = "synthetic-bedrock-token-value";

  function providerDeps(opts: {
    config?: string | null;
    env?: NodeJS.ProcessEnv;
    loggedIn?: boolean;
    codexInstalled?: boolean;
  }) {
    const commands: string[] = [];
    const reads: string[] = [];
    const base = makeDeps();
    const deps = makeDeps({
      env: opts.env ?? { HOME: "/synthetic/home", CODEX_HOME },
      readFile: (p: string) => {
        reads.push(p);
        return p === join(CODEX_HOME, "config.toml") ? (opts.config ?? null) : null;
      },
      exec: (cmd: string) => {
        commands.push(cmd);
        if (cmd === "codex --version" && opts.codexInstalled === false) throw new Error("codex: command not found");
        if (cmd === "npm install -g @openai/codex" && opts.codexInstalled === false) throw new Error("install refused in test");
        if (cmd === "codex login status" && !opts.loggedIn) throw new Error("Not logged in");
        return base.exec(cmd);
      },
    });
    return { deps, commands, reads };
  }

  const codexAuthStep = (result: SetupResult) => result.steps.find((s) => s.id === "codex_auth");

  it("passes the explicit Bedrock provider from the selected CODEX_HOME without an OpenAI login", async () => {
    const { deps, commands, reads } = providerDeps({
      config: BEDROCK_CONFIG,
      env: { HOME: "/synthetic/home", CODEX_HOME, AWS_BEARER_TOKEN_BEDROCK: TOKEN },
      loggedIn: false,
    });
    const result = await runSetup(deps, {});
    const step = codexAuthStep(result);
    expect(step?.status).toBe("pass");
    expect(step?.message).toContain("AWS_BEARER_TOKEN_BEDROCK");
    expect(step?.message).toContain("not that the provider accepts it");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(commands).not.toContain("codex login status");
    expect(reads).toContain(join(CODEX_HOME, "config.toml"));
    expect(reads).not.toContain(join("/synthetic/home", ".codex", "config.toml"));
  });

  it("fails with the provider's variable named, never its value, when the token is missing or blank", async () => {
    for (const env of [
      { HOME: "/synthetic/home", CODEX_HOME },
      { HOME: "/synthetic/home", CODEX_HOME, AWS_BEARER_TOKEN_BEDROCK: "   " },
    ]) {
      const { deps, commands } = providerDeps({ config: BEDROCK_CONFIG, env, loggedIn: true });
      const result = await runSetup(deps, {});
      const step = codexAuthStep(result);
      expect(step?.status).toBe("fail");
      expect(step?.message).toContain("AWS_BEARER_TOKEN_BEDROCK");
      expect(step?.fixHint).toContain("Export AWS_BEARER_TOKEN_BEDROCK");
      expect(step?.fixHint).not.toContain("codex login");
      expect(result.ready).toBe(false);
      expect(commands).not.toContain("codex login status");
    }
  });

  it("keeps the OpenAI login check for the default provider and for providers that require it", async () => {
    const requiresLogin = BEDROCK_CONFIG.replace("requires_openai_auth = false", "requires_openai_auth = true");
    for (const config of [null, 'model_provider = "openai"\n', requiresLogin]) {
      const env = { HOME: "/synthetic/home", CODEX_HOME, AWS_BEARER_TOKEN_BEDROCK: TOKEN };
      const ok = providerDeps({ config, env, loggedIn: true });
      expect(codexAuthStep(await runSetup(ok.deps, {}))?.status).toBe("pass");
      expect(ok.commands).toContain("codex login status");

      const notLoggedIn = providerDeps({ config, env, loggedIn: false });
      const step = codexAuthStep(await runSetup(notLoggedIn.deps, {}));
      expect(step?.status).toBe("fail");
      expect(step?.fixHint).toContain("codex login");
    }
  });

  it("reports a malformed-config explanation when the fallback OpenAI login fails", async () => {
    const env = { HOME: "/synthetic/home", CODEX_HOME, AWS_BEARER_TOKEN_BEDROCK: TOKEN };
    const { deps } = providerDeps({ config: "model_provider = [broken", env, loggedIn: false });
    const step = codexAuthStep(await runSetup(deps, {}));
    expect(step?.status).toBe("fail");
    expect(step?.message).toContain("config.toml could not be parsed");
  });

  it("skips the provider check when the Codex executable is missing", async () => {
    const { deps } = providerDeps({
      config: BEDROCK_CONFIG,
      env: { HOME: "/synthetic/home", CODEX_HOME, AWS_BEARER_TOKEN_BEDROCK: TOKEN },
      codexInstalled: false,
    });
    const result = await runSetup(deps, {});
    expect(result.steps.find((s) => s.id === "codex_install")?.status).toBe("fail");
    expect(codexAuthStep(result)?.status).toBe("skipped");
  });
});

describe("--providers: a provider the person didn't choose reads not selected, never failed (0.6.9 F3)", () => {
  const base = makeDeps().exec;
  /** A machine with Claude Code signed in and Codex neither installed nor installable. */
  function claudeOnlyMachine(execs: string[], claudeAuth = true): SetupDeps {
    return makeDeps({
      exec: (cmd: string) => {
        execs.push(cmd);
        if (cmd.startsWith("codex") || cmd.includes("@openai/codex")) throw new Error("codex unavailable");
        if (cmd === "claude auth status" && !claudeAuth) throw new Error("not logged in");
        return base(cmd);
      },
    });
  }

  it("leaves Codex out when the person chose Claude: not installed, not checked, and setup is ready", async () => {
    const execs: string[] = [];
    const result = await runSetup(claudeOnlyMachine(execs), { providers: ["claude"] });
    expect(result.steps.find((s) => s.id === "codex_install")).toMatchObject({ status: "skipped", message: expect.stringContaining("Not selected") });
    expect(result.steps.find((s) => s.id === "codex_auth")).toMatchObject({ status: "skipped", message: expect.stringContaining("Not selected") });
    expect(execs.filter((cmd) => cmd.includes("codex"))).toEqual([]);
    expect(result.ready).toBe(true);
  });

  it("without --providers still installs and checks both, so the same machine reads failed for Codex", async () => {
    const result = await runSetup(claudeOnlyMachine([]), {});
    expect(result.steps.find((s) => s.id === "codex_install")?.status).toBe("fail");
    expect(result.ready).toBe(false);
  });

  it("still reads failed for a provider the person chose", async () => {
    const result = await runSetup(claudeOnlyMachine([], false), { providers: ["claude"] });
    expect(result.steps.find((s) => s.id === "claude_auth")?.status).toBe("fail");
    expect(result.ready).toBe(false);
  });

  it("names a provider left out in the dry-run plan", async () => {
    const result = await runSetup(makeDeps(), { dryRun: true, providers: ["codex"] });
    expect(result.steps.find((s) => s.id === "claude_install")?.message).toContain("Not selected");
    expect(result.steps.find((s) => s.id === "codex_install")?.message).toContain("would be attempted");
  });

  it("records the choice as provider.selected, in a fixed order, so kernel boot can honour it", async () => {
    const recordProviders = vi.fn();
    const result = await runSetup(makeDeps({ recordProviders }), { providers: ["codex", "claude"] });
    expect(recordProviders.mock.calls).toEqual([["claude,codex"]]);
    expect(result.steps.find((s) => s.id === "providers_record")).toMatchObject({ status: "applied", message: expect.stringContaining("provider.selected=claude,codex") });
    expect(result.steps.find((s) => s.id === "providers_record")?.message).toContain("a kernel that already exists keeps its seats");
    const overridden = await runSetup(makeDeps({ recordProviders, env: { ...process.env, OPENRIG_PROVIDER_SELECTED: "codex" } }), { providers: ["claude"] });
    expect(overridden.steps.find((s) => s.id === "providers_record")?.message).toContain("OPENRIG_PROVIDER_SELECTED=codex in this environment takes precedence");
  });

  it("records nothing without --providers or on a dry run", async () => {
    const recordProviders = vi.fn();
    const bare = await runSetup(makeDeps({ recordProviders }), {});
    expect(bare.steps.find((s) => s.id === "providers_record")).toBeUndefined();
    const plan = await runSetup(makeDeps({ recordProviders }), { dryRun: true, providers: ["codex"] });
    expect(plan.steps.find((s) => s.id === "providers_record")).toMatchObject({ status: "skipped", message: "Dry run: would record provider.selected=codex." });
    expect(recordProviders).not.toHaveBeenCalled();
  });

  it("a choice that can't be saved is a warning with the command to save it, and setup stays ready", async () => {
    const deps = { ...claudeOnlyMachine([]), recordProviders: () => { throw new Error("config is read-only"); } };
    const result = await runSetup(deps, { providers: ["claude"] });
    expect(result.steps.find((s) => s.id === "providers_record")).toMatchObject({
      status: "warn",
      message: expect.stringContaining("config is read-only"),
      fixHint: "Run rig config set provider.selected claude.",
    });
    expect(result.ready).toBe(true);
  });

  it("parses the person's choice and rejects an unknown provider", async () => {
    expect(parseSetupProviders("claude")).toEqual(["claude"]);
    expect(parseSetupProviders("both")).toEqual(["claude", "codex"]);
    expect(parseSetupProviders(" Codex , claude ")).toEqual(["codex", "claude"]);
    expect(parseSetupProviders("gemini")).toEqual({ error: expect.stringContaining("Unknown provider 'gemini'") });
    expect(parseSetupProviders(",")).toEqual({ error: expect.stringContaining("needs claude, codex, or both") });
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.map(String).join(" ")); });
    process.exitCode = undefined;
    await new Command().addCommand(setupCommand(makeDeps())).parseAsync(["node", "rig", "setup", "--providers", "gemini"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Unknown provider 'gemini'");
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });
});

describe("rig setup: the router-line question", () => {
  let dir: string;
  let store: ConfigStore;
  beforeEach(() => {
    vi.stubEnv("OPENRIG_SKILLS_ROUTER_LINE_ENABLED", "");
    delete process.env["OPENRIG_SKILLS_ROUTER_LINE_ENABLED"];
    dir = mkdtempSync(join(tmpdir(), "setup-router-line-"));
    store = new ConfigStore(join(dir, "config.json"));
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  const routerStep = (result: SetupResult) => result.steps.find((s) => s.id === "router_line");

  it("shows the exact line and files, and an unanswered question isn't a yes: nothing is saved", async () => {
    const set = vi.spyOn(store, "set");
    const result = await runSetup(makeDeps({ routerLineStore: store }), {});
    expect(routerStep(result)).toMatchObject({ status: "skipped", message: expect.stringContaining("it isn't a yes"), fixHint: "rig setup --router-line yes, or rig setup --router-line no" });
    expect(result.routerLine).toMatchObject({ answer: "unasked", files: expect.stringContaining("AGENTS.md"), limit: expect.stringContaining("doesn't remove a line already written") });
    expect(result.routerLine.line).toContain("rig skill loadout --seat self");
    expect(result.routerLine.ifNo).toContain("This line isn't written");
    expect(result.routerLine.ifNo).toContain("names the `openrig-skills` router");
    expect(set).not.toHaveBeenCalled();
    expect(store.resolveWithSource("skills.router_line.enabled").source).toBe("default");
  });

  it("shows the exact text written, with OpenRig's markers, and prints it as written", async () => {
    const result = await runSetup(makeDeps({ routerLineStore: store }), {});
    const { written, line } = result.routerLine;
    expect(written).toBe(`<!-- BEGIN OpenRig MANAGED BLOCK: openrig-seat-skills.md -->\n${line}\n\n<!-- END OpenRig MANAGED BLOCK: openrig-seat-skills.md -->`);
    expect(result.routerLine.placement).toContain("after two newlines");
    const printed = routerLineLines(result.routerLine);
    expect(printed[1]).toContain("plus OpenRig's markers so it can be removed cleanly");
    const from = printed.indexOf("  Written exactly:") + 1;
    expect(printed.slice(from, from + written.split("\n").length).map((row) => row.slice(4)).join("\n")).toBe(written);
  });

  it.each([["yes", true], ["no", false]] as const)("saves --router-line %s and reads it back as the person's answer", async (choice, value) => {
    const result = await runSetup(makeDeps({ routerLineStore: store }), { routerLine: choice });
    expect(store.resolveWithSource("skills.router_line.enabled")).toMatchObject({ value, source: "file" });
    expect(routerStep(result)).toMatchObject({ status: "applied", message: expect.stringContaining(`Saved: ${choice}.`) });
    expect(result.routerLine).toMatchObject({ answer: choice, by: "saved" });
    // A later bare run reports the saved answer without asking again.
    const again = await runSetup(makeDeps({ routerLineStore: store }), {});
    expect(routerStep(again)).toMatchObject({ status: "pass", message: `Saved answer: ${choice}.` });
  });

  it("a dry run saves nothing, and reports a saved answer as skipped like every dry-run step", async () => {
    const result = await runSetup(makeDeps({ routerLineStore: store }), { dryRun: true, routerLine: "yes" });
    expect(routerStep(result)).toMatchObject({ status: "skipped", message: "Dry run: would save your router-line answer: yes." });
    expect(store.resolveWithSource("skills.router_line.enabled").source).toBe("default");
    store.set("skills.router_line.enabled", "true");
    const saved = await runSetup(makeDeps({ routerLineStore: store }), { dryRun: true });
    expect(routerStep(saved)).toMatchObject({ status: "skipped", message: "Dry run: Saved answer: yes." });
  });

  it("says when the environment overrides the saved answer", async () => {
    process.env["OPENRIG_SKILLS_ROUTER_LINE_ENABLED"] = "false";
    const result = await runSetup(makeDeps({ routerLineStore: store }), { routerLine: "yes" });
    expect(routerStep(result)).toMatchObject({ status: "warn", message: expect.stringContaining("overrides it (no)") });
    expect(result.routerLine).toMatchObject({ answer: "no", by: "environment" });
  });

  it("refuses an answer other than yes or no before running setup", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.map(String).join(" ")); });
    process.exitCode = undefined;
    await new Command().addCommand(setupCommand(makeDeps({ routerLineStore: store }))).parseAsync(["node", "rig", "setup", "--router-line", "maybe"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain('--router-line takes yes or no, got "maybe".');
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });
});

// Answering the router line is one answer, not another setup run. A first user on a machine without Codex answered
// `rig setup --router-line no`: setup ran every step again, its Codex checks failed, and it exited 1; the --json retry
// ran the whole setup again and printed nothing for over two minutes.
describe("rig setup --router-line on its own saves only that answer", () => {
  let dir: string;
  let store: ConfigStore;
  beforeEach(() => {
    vi.stubEnv("OPENRIG_SKILLS_ROUTER_LINE_ENABLED", "");
    delete process.env["OPENRIG_SKILLS_ROUTER_LINE_ENABLED"];
    dir = mkdtempSync(join(tmpdir(), "setup-router-only-"));
    store = new ConfigStore(join(dir, "config.json"));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

  // No Codex on this machine, as in the person's run, so a whole setup would fail its Codex checks.
  const noCodex = (overrides?: Partial<SetupDeps>) => {
    const tools = makeDeps().exec;
    return makeDeps({ routerLineStore: store, exec: vi.fn((cmd: string) => { if (cmd.startsWith("codex")) throw new Error("codex: command not found"); return tools(cmd); }), ...overrides });
  };
  const run = async (deps: SetupDeps, args: string[]) => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a) => { errors.push(a.map(String).join(" ")); });
    const { logs, exitCode } = await captureLogs(async () => {
      await new Command().addCommand(setupCommand(deps)).parseAsync(["node", "rig", "setup", ...args]);
    });
    return { logs, output: logs.join("\n"), exitCode, errors };
  };

  it("`rig setup --router-line no` exits 0, says it saved no and ran nothing else, and no other step runs", async () => {
    const deps = noCodex();
    const r = await run(deps, ["--router-line", "no"]);
    expect(r.exitCode).toBeUndefined();
    expect(r.logs).toEqual([
      "  [APPLIED] router_line: Saved: no. Seats don't add the line.",
      "Only your router-line answer was saved; no other setup step ran. Run rig setup on its own for the rest.",
    ]);
    expect(deps.exec).not.toHaveBeenCalled();
    expect(deps.writeFile).not.toHaveBeenCalled();
    expect(store.resolveWithSource("skills.router_line.enabled")).toMatchObject({ value: false, source: "file" });
  });

  it("with --json it answers at once: one JSON result with the saved step, and nothing else runs", async () => {
    const deps = noCodex();
    const r = await run(deps, ["--router-line", "yes", "--json"]);
    expect(r.exitCode).toBeUndefined();
    expect(r.logs).toHaveLength(1);
    const out = JSON.parse(r.logs[0]!);
    expect(out).toMatchObject({ scope: "router-line", saved: true, steps: [{ id: "router_line", status: "applied" }], routerLine: { answer: "yes", by: "saved" } });
    expect(out.note).toContain("no other setup step ran");
    expect(r.errors).toEqual([]);
    expect(deps.exec).not.toHaveBeenCalled();
  });

  it("a dry run saves nothing and says so", async () => {
    const deps = noCodex();
    const r = await run(deps, ["--router-line", "no", "--dry-run"]);
    expect(r.exitCode).toBeUndefined();
    expect(r.logs).toEqual(["  [SKIP] router_line: Dry run: would save your router-line answer: no.", "Dry run: nothing was saved, and no other setup step ran."]);
    expect(store.resolveWithSource("skills.router_line.enabled").source).toBe("default");
    expect(deps.exec).not.toHaveBeenCalled();
  });

  it("an answer it couldn't save exits 1, with the reason and the command that saves it", async () => {
    const broken = { resolveWithSource: (key: string) => store.resolveWithSource(key), set: () => { throw new Error("EACCES: config.json"); } };
    const deps = noCodex({ routerLineStore: broken });
    const r = await run(deps, ["--router-line", "no"]);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("  [WARN] router_line: Couldn't save the router-line answer: EACCES: config.json");
    expect(r.output).toContain("       Fix: rig config set skills.router_line.enabled false");
    expect(r.output).toContain("The answer wasn't saved, and no other setup step ran.");
    expect(deps.exec).not.toHaveBeenCalled();
  });
});
