import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { goldenPathNextSteps, installingAgentReminderLines, setupCommand, type SetupDeps, type SetupResult } from "../src/commands/setup.js";

// Exercise the real command/result path without probing or changing this host. A case can set the doctor checks.
const doctor = vi.hoisted(() => ({ checks: [] as Array<Record<string, unknown>> }));
vi.mock("../src/commands/doctor.js", () => ({
  runDoctorChecks: () => ({ checks: doctor.checks, asyncChecks: [] }),
}));
vi.mock("../src/config-store.js", () => ({
  ConfigStore: class {
    resolve() { return { daemon: { host: "127.0.0.1", port: 1 } }; }
  },
}));

const originalExitCode = process.exitCode;
afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(failed: boolean): SetupDeps {
  return {
    platform: "darwin",
    env: {},
    exec: vi.fn((cmd: string) => {
      if (cmd === "claude auth status" && failed) throw new Error("fixture login missing");
      if (cmd === "cmux capabilities --json") return '{"capabilities":[]}';
      return "available";
    }),
    readFile: () => null,
    exists: () => false,
    writeFile: vi.fn(),
    mkdirp: vi.fn(),
  };
}

function expectConversationRoute(text: string): void {
  expect(text).toContain("Show the person OpenRig: open the OpenRig TUI and operator for them now");
  expect(text).toContain("On a Mac, offer Ghostty once");
  expect(text).toContain("rig setup --ghostty");
  expect(text).toContain("--no-ghostty");
  expect(text).toContain("preserve earlier choices such as --no-herdr");
  expect(text).toContain("rig terminal open saved:kernel");
  expect(text).toContain("rig terminal open saved:kernel --window --json");
  expect(text).toContain("On a desktop, no copying or typing for the person; check the result notes, not just CLI success");
  expect(text).toContain("Over headless SSH: ask the person to open a new terminal/tab and give the exact connection/attach command");
  expect(text).toContain("then hand them to the ready operator");
  expect(text).toContain("Do not implement the person's project yourself");
  expect(text).toContain("Started is not ready");
  expect(text).toContain("rig context get reference/getting-started.md#incomplete-setup-and-restart");
}

describe("setup conversation handoff output", () => {
  for (const mode of ["dry-run", "failed", "ready"] as const) {
    for (const json of [false, true]) {
      it(`${mode} retains its outcome and offers the operator route in ${json ? "JSON" : "human output"}`, async () => {
        process.exitCode = undefined;
        vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
        const logs: string[] = [];
        vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
        const deps = fixture(mode === "failed");
        const program = new Command().addCommand(setupCommand(deps));
        await program.parseAsync(["node", "rig", "setup", ...(mode === "dry-run" ? ["--dry-run"] : []), ...(json ? ["--json"] : [])]);

        const output = logs.join("\n");
        expect(process.exitCode).toBe(mode === "failed" ? 1 : undefined);
        if (json) {
          expect(logs).toHaveLength(1);
          const result = JSON.parse(output) as SetupResult & { nextSteps: string[] };
          expect(result.ready).toBe(mode === "ready");
          expect(result.profile).toBe("core");
          expect(result.platform).toBe("darwin");
          expect(result.runtimeConfig.length).toBeGreaterThan(0);
          expectConversationRoute(result.nextSteps?.join("\n") ?? "");
          if (mode === "failed") {
            expect(result.steps).toContainEqual(expect.objectContaining({ id: "claude_auth", status: "fail", message: expect.stringContaining("fixture login missing") }));
          } else if (mode === "dry-run") {
            expect(result.steps.every((step) => step.status === "skipped")).toBe(true);
          }
        } else {
          expectConversationRoute(output);
          expect(output.includes("Setup complete.")).toBe(mode === "ready");
          expect(output).toContain("Permission policy (optional");
          if (mode === "failed") expect(output).toContain("fixture login missing");
          if (mode === "dry-run") {
            expect(output).toContain("Plan only: no setup changes were made; readiness was not checked.");
            // A short installer read must still reach the conversation handoff.
            expectConversationRoute(output.split("\n").slice(0, 80).join("\n"));
          }
        }
        if (mode === "dry-run") {
          expect(deps.exec).not.toHaveBeenCalled();
          expect(deps.writeFile).not.toHaveBeenCalled();
          expect(deps.mkdirp).not.toHaveBeenCalled();
          expect(fetch).not.toHaveBeenCalled();
        }
      });
    }
  }
});


it.each([
  [[], "offers Ghostty once"],
  [["--ghostty"], "installation would be attempted"],
  [["--no-ghostty"], "declined"],
] as const)("keeps the Ghostty choice in dry-run JSON: %j", async (flags, expected) => {
  const logs: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args.map(String).join(" ")));
  const program = new Command().exitOverride().addCommand(setupCommand(fixture(false)));
  await program.parseAsync(["node", "rig", "setup", "--dry-run", "--json", ...flags]);
  const result = JSON.parse(logs[0]!) as SetupResult;
  expect(result.steps.find(step => step.id === "ghostty_install")?.message).toContain(expected);
});

// The installer's step 4 consumes only `rig setup`'s exit status and prints setup's own output. These five
// cases pin that boundary: an incomplete setup exits 1 and lists what is left (each with its Fix) under
// "Some steps need attention"; a ready one exits 0 with "Setup complete.". A failed provider probe is listed
// as "not ready to launch" with the probe's own error, whatever the cause, so the installer names no sign-in.
describe("the installer's setup boundary", () => {
  const run = async (exec: (cmd: string) => string, flags: string[] = []) => {
    process.exitCode = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    const deps: SetupDeps = { platform: "darwin", env: {}, exec: vi.fn(exec), readFile: () => null, exists: () => false, writeFile: vi.fn(), mkdirp: vi.fn() };
    await new Command().addCommand(setupCommand(deps)).parseAsync(["node", "rig", "setup", ...flags]);
    const output = logs.join("\n");
    // The list itself, up to the line after it: setup's closing lines repeat each item's Fix at the very end.
    const attention = output.slice(output.indexOf("Some steps need attention:"), output.indexOf("A harness needs a login only"));
    return { exitCode: process.exitCode, output, attention };
  };
  const ok = (cmd: string) => cmd === "cmux capabilities --json" ? '{"capabilities":[]}' : "available";

  it("a sign-in only: exit 1, the provider listed with its Fix", async () => {
    const r = await run((cmd) => { if (cmd === "claude auth status") throw new Error("Not logged in"); return ok(cmd); });
    expect(r.exitCode).toBe(1);
    expect(r.attention).toContain("claude_auth: Claude Code is installed but not ready to launch: Not logged in");
    expect(r.attention).toContain("Fix: Run `claude auth login`");
  });

  it("a real failure beside a sign-in: exit 1, both listed", async () => {
    const r = await run((cmd) => {
      if (cmd === "claude auth status") throw new Error("Not logged in");
      if (cmd === "codex --version" || cmd === "npm install -g @openai/codex") throw new Error("npm ERR! network");
      return ok(cmd);
    });
    expect(r.exitCode).toBe(1);
    expect(r.attention).toContain("claude_auth:");
    expect(r.attention).toContain("codex_install:");
  });

  it("ready: exit 0 and Setup complete", async () => {
    const r = await run(ok);
    expect(r.exitCode).toBeUndefined();
    expect(r.output).toContain("Setup complete.");
    expect(r.output).not.toContain("Some steps need attention:");
  });

  it("an unselected provider is not a failure: exit 0 with only the chosen provider checked", async () => {
    const r = await run((cmd) => { if (cmd.startsWith("codex")) throw new Error("codex absent"); return ok(cmd); }, ["--providers", "claude"]);
    expect(r.exitCode).toBeUndefined();
    expect(r.output).toContain("Setup complete.");
    expect(r.output).toContain("codex_auth: Not selected");
    // Ready for Claude alone, and still told that a built-in team's Codex seat needs that login, as doctor says.
    expect(r.output).toContain("A built-in team can use one you didn't select: starter runs its reviewer on Codex.");
  });

  it("an uncertain probe is listed with its own error, not as a confirmed missing login", async () => {
    const r = await run((cmd) => { if (cmd === "claude auth status") throw new Error("Command timed out after 10000ms"); return ok(cmd); });
    expect(r.exitCode).toBe(1);
    expect(r.attention).toContain("claude_auth: Claude Code is installed but not ready to launch: Command timed out after 10000ms");
    expect(r.attention).not.toMatch(/not logged in/i);
  });

  // A failed doctor check leaves setup not ready, so it's listed too. A provider check is a reused step, so it isn't
  // listed twice.
  it("a failed doctor check: exit 1, listed with its Fix, and a reused provider step listed once", async () => {
    doctor.checks = [
      { name: "port", status: "fail", message: "Port 127.0.0.1:7433 is in use by another process.",
        fix: "Stop the process using port 7433, or start the daemon on a different port with: rig daemon start --port <port>" },
      { name: "claude_auth", status: "fail", message: "Claude Code is installed but not ready to launch: Not logged in" },
    ];
    try {
      const r = await run((cmd) => { if (cmd === "claude auth status") throw new Error("Not logged in"); return ok(cmd); });
      expect(r.exitCode).toBe(1);
      expect(r.attention).toContain("port: Port 127.0.0.1:7433 is in use by another process.");
      expect(r.attention).toContain("Fix: Stop the process using port 7433");
      expect(r.attention.split("claude_auth:").length - 1).toBe(1);
    } finally {
      doctor.checks = [];
    }
  });

  // A first user on a shared machine whose configured port is served by another OS user's OpenRig daemon, or a share set
  // up through config alone: setup stays ready and exits 0, and still shows whose daemon it is and the way on.
  it("another user's daemon on the configured port: exit 0, Setup complete, and the warning listed with its Fix", async () => {
    doctor.checks = [
      { name: "port", status: "warn",
        message: "Port 127.0.0.1:7433 is in use by an OpenRig daemon of another OS user: the endpoint reports euid 1001; your euid is 1002.",
        fix: "To run your own, give this OpenRig home a free port and start its daemon there." },
      { name: "cmux", status: "warn", message: "cmux is not installed." },
    ];
    try {
      const r = await run(ok);
      expect(r.exitCode).toBeUndefined();
      expect(r.output).toContain("Setup complete.");
      expect(r.attention).toContain("port: Port 127.0.0.1:7433 is in use by an OpenRig daemon of another OS user: the endpoint reports euid 1001");
      expect(r.attention).toContain("Fix: To run your own, give this OpenRig home a free port and start its daemon there.");
      expect(r.attention).not.toContain("cmux:");
    } finally {
      doctor.checks = [];
    }
  });
});

// Setup runs doctor's checks at its end. A login shell that doesn't find `rig` is listed under "Some steps need
// attention" with its Fix, and setup stays ready: it's a warning, never a gate.
it("setup lists doctor's rig_login_shell warning with its Fix and stays ready", async () => {
  doctor.checks = [{ name: "rig_login_shell", status: "warn",
    message: "rig runs in this shell (/home/sam/.npm-global/bin/rig), but a login shell (zsh -l) doesn't find it.",
    fix: "Add its folder to PATH in ~/.zprofile: export PATH=\"/home/sam/.npm-global/bin:$PATH\", then restart the app." }];
  try {
    process.exitCode = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    const deps: SetupDeps = { platform: "darwin", env: {}, exec: vi.fn((cmd: string) => cmd === "cmux capabilities --json" ? '{"capabilities":[]}' : "available"),
      readFile: () => null, exists: () => false, writeFile: vi.fn(), mkdirp: vi.fn() };
    await new Command().addCommand(setupCommand(deps)).parseAsync(["node", "rig", "setup", "--providers", "claude"]);
    const output = logs.join("\n");
    expect(process.exitCode).toBeUndefined();
    expect(output).toContain("Setup complete.");
    const attention = output.slice(output.indexOf("Some steps need attention:"));
    expect(attention).toContain("rig_login_shell: rig runs in this shell (/home/sam/.npm-global/bin/rig), but a login shell (zsh -l) doesn't find it.");
    expect(attention).toContain("Fix: Add its folder to PATH in ~/.zprofile");
  } finally {
    doctor.checks = [];
  }
});

// A whole setup run, where the person asked for one: --router-line beside another setup option, a --json run that says
// what it's doing while it works, and the daemon's default address on a machine with Tailscale.
describe("setup's whole run: the router line beside other options, --json progress, the daemon address", () => {
  const ok = (cmd: string) => cmd === "cmux capabilities --json" ? '{"capabilities":[]}' : "available";
  const run = async (flags: string[], extra: Partial<SetupDeps> = {}) => {
    process.exitCode = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.map(String).join(" ")); });
    const saved: string[] = [];
    const deps: SetupDeps = {
      platform: "darwin", env: {}, exec: vi.fn(ok), readFile: () => null, exists: () => false, writeFile: vi.fn(), mkdirp: vi.fn(),
      routerLineStore: { resolveWithSource: () => ({ value: false, source: "default", defaultValue: false }), set: (key: string, value: string) => { saved.push(`${key}=${value}`); } },
      daemonBind: () => ({ explicit: false, tailscaleIp: null }),
      ...extra,
    };
    await new Command().addCommand(setupCommand(deps)).parseAsync(["node", "rig", "setup", ...flags]);
    return { exitCode: process.exitCode, logs, errors, output: logs.join("\n"), deps, saved };
  };

  it("--router-line beside another setup option still runs the whole setup and saves the answer as one of its steps", async () => {
    const r = await run(["--providers", "claude", "--router-line", "yes"]);
    expect(r.exitCode).toBeUndefined();
    expect(r.deps.exec).toHaveBeenCalled();
    expect(r.output).toMatch(/\] tmux_install: /);
    expect(r.output).toContain("  [APPLIED] router_line: Saved: yes.");
    expect(r.output).toContain("Setup complete.");
    expect(r.saved).toEqual(["skills.router_line.enabled=true"]);
  });

  it("--json says on stderr what it's doing while it runs, and stdout stays one JSON result", async () => {
    const r = await run(["--json", "--providers", "claude"]);
    expect(r.exitCode).toBeUndefined();
    expect(r.logs).toHaveLength(1);
    const result = JSON.parse(r.logs[0]!) as SetupResult;
    expect(result.ready).toBe(true);
    expect(r.errors[0]).toBe("rig setup: running every setup step (installs and checks can take a few minutes); the JSON result prints when they finish.");
    // Each step says so as it lands, so a long install or check never looks like a hang.
    for (const step of result.steps) expect(r.errors).toContain(`rig setup: ${step.id}: ${step.status}`);
    expect(r.errors).toContain("rig setup: verification: running the doctor checks");
  });

  it("without --json, or in a dry run, it prints no progress lines", async () => {
    expect((await run(["--providers", "claude"])).errors.filter((line) => line.startsWith("rig setup:"))).toEqual([]);
    expect((await run(["--json", "--dry-run"])).errors.filter((line) => line.startsWith("rig setup:"))).toEqual([]);
  });

  it("with Tailscale active and no bind chosen, it says the daemon also listens on the Tailscale address, why, and how to keep it local", async () => {
    const bind = { daemonBind: () => ({ explicit: false, tailscaleIp: "100.101.102.103" }) };
    const text = await run(["--providers", "claude"], bind);
    expect(text.output).toContain("Daemon address: Tailscale is active on this machine, so by default `rig daemon start` listens on 127.0.0.1 and on its Tailscale address, 100.101.102.103: your other OpenRig machines can then reach it over your tailnet.");
    expect(text.output).toContain("  To keep it on this machine only: rig config set daemon.host 127.0.0.1 (it applies from the daemon's next start).");
    const json = JSON.parse((await run(["--json", "--providers", "claude"], bind)).logs[0]!) as SetupResult;
    expect(json.daemonBind).toMatchObject({ hosts: ["127.0.0.1", "100.101.102.103"], change: expect.stringContaining("rig config set daemon.host 127.0.0.1") });
    const plan = JSON.parse((await run(["--json", "--dry-run"], bind)).logs[0]!) as SetupResult;
    expect(plan.daemonBind?.hosts).toEqual(["127.0.0.1", "100.101.102.103"]);
  });

  it("says nothing about the address when the bind is chosen, or Tailscale isn't active; the default bind itself is unchanged", async () => {
    for (const facts of [{ explicit: true, tailscaleIp: null }, { explicit: false, tailscaleIp: null }]) {
      const r = await run(["--providers", "claude"], { daemonBind: () => facts });
      expect(r.output).not.toContain("Daemon address:");
      expect((JSON.parse((await run(["--json", "--providers", "claude"], { daemonBind: () => facts })).logs[0]!) as SetupResult).daemonBind).toBeUndefined();
    }
  });
});

// Two readers meet setup's end. The person at the terminal finds the outcome and their next step last, or what's still
// to fix; an installing agent that reads only the end (`rig setup | tail -40`) still meets its whole reminder just above.
describe("setup's end: the person's outcome last, the installing agent's reminder whole just above it", () => {
  const TAIL = 40;
  // Addressed to the person, so an installing agent that acts on the last line of output doesn't take this step as its own.
  const READY = "Setup complete. Your next step (an installing agent follows its own steps above instead): rig daemon start (if it isn't running), then rig terminal open saved:kernel --window to talk to the operator.";
  const ok = (cmd: string) => cmd === "cmux capabilities --json" ? '{"capabilities":[]}' : "available";
  const notReady = (cmd: string) => {
    if (cmd === "claude auth status") throw new Error("Not logged in");
    if (cmd === "codex --version" || cmd === "npm install -g @openai/codex") throw new Error("npm ERR! network");
    return ok(cmd);
  };
  const run = async (exec: (cmd: string) => string, flags: readonly string[]) => {
    process.exitCode = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    const deps: SetupDeps = {
      platform: "darwin", env: {}, exec: vi.fn(exec), readFile: () => null, exists: () => false, writeFile: vi.fn(), mkdirp: vi.fn(),
      routerLineStore: { resolveWithSource: () => ({ value: false, source: "default", defaultValue: false }), set: vi.fn() },
      recordProviders: vi.fn(), daemonBind: () => ({ explicit: false, tailscaleIp: null }),
    };
    await new Command().addCommand(setupCommand(deps)).parseAsync(["node", "rig", "setup", ...flags]);
    return { exitCode: process.exitCode, logs, lines: logs.join("\n").split("\n") };
  };
  // The reminder's last whole copy: how many lines from the end it starts, and the non-blank lines printed after it.
  const lastReminder = (lines: string[]) => {
    const reminder = installingAgentReminderLines();
    for (let at = lines.length - reminder.length; at >= 0; at--) {
      if (reminder.every((line, k) => lines[at + k] === line)) {
        return { fromEnd: lines.length - at, after: lines.slice(at + reminder.length).filter((line) => line.trim()) };
      }
    }
    return { fromEnd: Number.POSITIVE_INFINITY, after: [] as string[] };
  };

  it("ready: the last line is Setup complete with the next step, and the reminder is whole within the tail", async () => {
    const r = await run(ok, ["--providers", "claude"]);
    expect(r.exitCode).toBeUndefined();
    const end = lastReminder(r.lines);
    expect(end.after).toEqual([READY]);
    expect(end.fromEnd).toBeLessThanOrEqual(TAIL);
  });

  it("ready with a warning: Setup complete with the next step, then the warning with its Fix", async () => {
    doctor.checks = [{ name: "rig_login_shell", status: "warn",
      message: "rig runs in this shell (/home/sam/.npm-global/bin/rig), but a login shell (zsh -l) doesn't find it.",
      fix: "Add its folder to PATH in ~/.zprofile: export PATH=\"/home/sam/.npm-global/bin:$PATH\", then restart the app." }];
    try {
      const r = await run(ok, ["--providers", "claude"]);
      expect(r.exitCode).toBeUndefined();
      const end = lastReminder(r.lines);
      expect(end.after).toEqual([
        READY,
        "Also worth fixing (details above):",
        "  rig_login_shell: Add its folder to PATH in ~/.zprofile: export PATH=\"/home/sam/.npm-global/bin:$PATH\", then restart the app.",
      ]);
      expect(end.fromEnd).toBeLessThanOrEqual(TAIL);
    } finally {
      doctor.checks = [];
    }
  });

  it("not ready: the last lines name each step still to fix with its Fix, and the reminder is whole within the tail", async () => {
    const r = await run(notReady, []);
    expect(r.exitCode).toBe(1);
    const end = lastReminder(r.lines);
    expect(end.after).toEqual([
      "Setup isn't complete. Still to fix (details above):",
      "  claude_auth: Run `claude auth login` or open `claude` once to complete authentication, then rerun `rig setup`.",
      "  codex_install: Install Codex with `npm install -g @openai/codex`.",
    ]);
    expect(end.fromEnd).toBeLessThanOrEqual(TAIL);
  });

  // A failed `brew install tmux` records the exec error, which carries the command's whole stderr, and has no Fix. The
  // closing lines give its first line only, so a long diagnostic can't push the reminder out of the tail.
  it("not ready with a long install error: the step's first line at the end, its full message above, the reminder within the tail", async () => {
    const message = ["Command failed: brew install tmux", ...Array.from({ length: 40 }, (_, k) => `Error: brew diagnostic line ${k + 1}`)].join("\n");
    const r = await run((cmd) => {
      if (cmd === "tmux -V") throw new Error("tmux: command not found");
      if (cmd === "brew install tmux") throw new Error(message);
      return ok(cmd);
    }, ["--providers", "claude"]);
    expect(r.exitCode).toBe(1);
    const end = lastReminder(r.lines);
    expect(end.after).toEqual([
      "Setup isn't complete. Still to fix (details above):",
      "  tmux_install: Failed to install tmux: Command failed: brew install tmux",
    ]);
    expect(end.fromEnd).toBeLessThanOrEqual(TAIL);
    expect(r.lines.slice(0, r.lines.length - end.fromEnd).join("\n")).toContain(`  tmux_install: Failed to install tmux: ${message}`);
  });

  it("--json is unchanged: one JSON result, its nextSteps exactly the golden path, and none of the closing lines", async () => {
    for (const [exec, flags] of [[ok, ["--providers", "claude"]], [notReady, []], [ok, ["--dry-run"]]] as const) {
      const r = await run(exec, ["--json", ...flags]);
      expect(r.logs).toHaveLength(1);
      const result = JSON.parse(r.logs[0]!) as SetupResult & { nextSteps: string[] };
      expect(result.nextSteps).toEqual(goldenPathNextSteps());
      expect(r.logs[0]).not.toMatch(/Setup complete\. Your next step|Setup isn't complete|Still to fix|Also worth fixing|Plan only: no setup changes were made\. Next/);
    }
  });
});
