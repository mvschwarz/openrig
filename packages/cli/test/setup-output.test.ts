import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { SETUP_PERSON_NEXT, goldenPathNextSteps, installingAgentReminderLines, setupCommand, type SetupDeps, type SetupResult } from "../src/commands/setup.js";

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
  // The installing agent's route is the person's own setup steps, else the rigs skill's step 2: setup points there, with the
  // tail's handover command, instead of a second copy of the skill's steps (a maintainers' decision).
  expect(text).toContain("Installing agent: if the person gave you their own setup steps (for example openrig.ai's setup.txt), keep following those, and don't describe this part.");
  expect(text).toContain("Otherwise, from here follow the rigs skill's step 2");
  expect(text).toContain("Don't describe these steps to the person.");
  expect(text).toContain("rig queue create --destination <it> --return-route auto");
  expect(text).toContain("rig terminal open saved:kernel");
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

// A guided install (a setup paste whose own steps say what comes next) ran setup and its agent met a second, longer path meant for an
// installing agent: the TUI, the operator handover, the plugin and the permission menu. --guided prints what setup did and checked only.
describe("setup --guided leaves the next steps to its guide", () => {
  for (const mode of ["ready", "failed"] as const) {
    it(`${mode}: the outcome and the checks, never the installing-agent path, the manual path or the permission menu`, async () => {
      process.exitCode = undefined;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
      const logs: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
      const program = new Command().addCommand(setupCommand(fixture(mode === "failed")));
      await program.parseAsync(["node", "rig", "setup", "--guided", "--providers", "claude", "--no-ghostty", "--router-line", "no"]);
      const output = logs.join("\n");
      expect(output.includes("Setup complete.")).toBe(mode === "ready");
      if (mode === "failed") { expect(output).toContain("fixture login missing"); expect(process.exitCode).toBe(1); }
      for (const absent of ["Installing agent", "Manual path", "Permission policy (optional", "hand them to the ready operator", "rig terminal open saved:kernel", "openrig plugin"])
        expect(output, absent).not.toContain(absent);
      expect(output, "the router line it already answered isn't asked again").not.toContain("Answer: rig setup --router-line");
    });
  }
  it("--guided counts as a setup option: with --router-line alone it still runs setup, not only the answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    await new Command().addCommand(setupCommand(fixture(false))).parseAsync(["node", "rig", "setup", "--guided", "--router-line", "no"]);
    expect(logs.join("\n")).toContain("Setup complete.");
  });
  it("JSON keeps its nextSteps for a program that reads them", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    await new Command().addCommand(setupCommand(fixture(false))).parseAsync(["node", "rig", "setup", "--guided", "--json"]);
    expect((JSON.parse(logs.join("\n")) as { nextSteps: string[] }).nextSteps.length).toBeGreaterThan(0);
  });
});

// A person who sets OpenRig up by hand (a terminal, no agent marker) ends on one plain next step, with none of the installing agent's
// blocks; an agent's output is unchanged; when setup can't tell who reads, both.
describe("setup's ending, by who reads it", () => {
  const unasked = { resolveWithSource: () => ({ value: false, source: "default", defaultValue: false }), set: () => {} } as unknown as SetupDeps["routerLineStore"];
  const run = async (env: NodeJS.ProcessEnv, isTTY: boolean | undefined, flags: string[] = [], extra: Partial<SetupDeps> = {}): Promise<string> => {
    process.exitCode = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    const deps = { ...fixture(false), env, isTTY, routerLineStore: unasked, ...extra };
    await new Command().addCommand(setupCommand(deps)).parseAsync(["node", "rig", "setup", ...flags]);
    return logs.join("\n");
  };

  it("a person by hand: the plain next step last, and none of the installing agent's lines", async () => {
    const text = await run({}, true);
    expect(text.trimEnd().split("\n").at(-1)).toBe(SETUP_PERSON_NEXT);
    expect(SETUP_PERSON_NEXT).toBe("Next: rig daemon start, then rig ui open.");
    expect(text).not.toContain("Installing agent");
    expect(text).not.toContain("Don't describe these steps to the person.");
    expect(text).not.toContain("your agent recommends");
    expect(text).toContain("Setup complete.");
    // The Ghostty offer (macOS), said to the person.
    expect(text).toContain("Ghostty, for the OpenRig view, isn't installed: rig setup --ghostty installs it, rig setup --no-ghostty skips it.");
  });

  it("a person by hand: every step is said to them, and a command to run again keeps the choices they gave (--no-herdr, --providers)", async () => {
    const text = await run({}, true, ["--no-herdr", "--providers", "claude"]);
    expect(text).toContain("Ghostty, for the OpenRig view, isn't installed: rig setup --no-herdr --providers claude --ghostty installs it, rig setup --no-herdr --providers claude --no-ghostty skips it.");
    expect(text).not.toMatch(/rig setup --(?:no-)?ghostty\b/);   // never the bare command, which brings back Herdr and both providers
    expect(text).toContain("Not selected: you chose Claude Code (--providers), so Codex is not installed here.");
    expect(text).toContain("Read the line and the files below, then answer with one of the two commands after Fix.");
    expect(text).not.toMatch(/the person|installing agent/i);
  });

  it("a person's dry run on macOS: the Ghostty offer said to them; with no --providers, the providers hint too", async () => {
    const text = await run({}, true, ["--dry-run"]);
    expect(text).toContain("Dry run: Ghostty, for the OpenRig view, isn't installed: rig setup --ghostty installs it, rig setup --no-ghostty skips it.");
    expect(text).toContain("If you use only one, pass it,");
    expect(text).not.toMatch(/the person|installing agent/i);
  });

  it("a dry run with Ghostty already installed says so, and never offers it as missing", async () => {
    const installed = { exists: (p: string) => p === "/Applications/Ghostty.app" };
    for (const env of [{}, { CLAUDECODE: "1" }]) {
      const text = await run(env, true, ["--dry-run"], installed);
      expect(text).toContain("[SKIP] ghostty_install: Dry run: Ghostty is already installed.");
      expect(text).not.toMatch(/isn't installed|offers Ghostty once/);
    }
  });

  it("a dry run's commands to run again carry the router-line answer it didn't save, and a person's --no-ghostty", async () => {
    const dry = await run({}, true, ["--dry-run", "--providers", "claude", "--router-line", "no"]);
    expect(dry).toContain("rig setup --providers claude --router-line no --ghostty installs it, rig setup --providers claude --router-line no --no-ghostty skips it.");
    const real = await run({}, true, ["--no-ghostty"]);
    expect(real).toContain("for example rig setup --no-ghostty --providers claude; the other then reads not selected instead of failed.");
    // The Ghostty command itself replaces the person's Ghostty choice, never repeats or contradicts it.
    const { setupAgain } = await import("../src/commands/setup.js");
    expect(setupAgain({ ghostty: false, herdr: false }, "--ghostty")).toBe("rig setup --no-herdr --ghostty");
    expect(setupAgain({ routerLine: "yes" }, "--no-ghostty")).toBe("rig setup --router-line yes --no-ghostty");
  });

  it("an agent's dry run and unanswered router line: unchanged, addressed to the installing agent", async () => {
    const text = await run({ CLAUDECODE: "1" }, true, ["--dry-run"]);
    expect(text).toContain("Dry run: the installing agent offers Ghostty once; only Yes installs it.");
    expect(text).toContain("Show the person the line and files below, then save their answer.");
    expect(text).toContain("If the person chose one, pass it,");
  });

  for (const [name, env] of [["Claude Code", { CLAUDECODE: "1" }], ["Codex", { CODEX_SANDBOX: "seatbelt" }], ["an OpenRig seat", { OPENRIG_NODE_ID: "n1" }]] as const) {
    it(`an agent (${name}): unchanged, with its route and reminder, and no person's line`, async () => {
      const text = await run({ ...env }, true);
      expectConversationRoute(text);
      expect(text).toContain("your agent recommends");
      expect(text).not.toContain(SETUP_PERSON_NEXT);
    });
  }

  it("can't tell (no terminal, no marker): both, the agent's reminder still last", async () => {
    const text = await run({}, false);
    expectConversationRoute(text);
    expect(text).toContain(SETUP_PERSON_NEXT);
    expect(text.trimEnd().split("\n").at(-1)).toContain("SKILL.md");
  });
});

// #5371, in #5833's reader model: the person at the terminal finds the outcome last, with what's still to fix or their next
// step. When setup can't tell who reads, the same lines sit just above the installing agent's reminder, which stays last
// and whole, so an agent that reads only the end (`rig setup | tail -40`) still meets it.
describe("setup's end: the person's outcome last, and the installing agent's reminder whole after it when setup can't tell who reads", () => {
  const TAIL = 40;
  // A Claude-only setup ends with the team to ask for (the single-provider cases are below).
  const ADAPT = "Then, for a first team, ask your Operator in Studio to adapt starter to Claude Code: as shipped, starter's reviewer runs on Codex, so rig up starter alone would stop at it.";
  const ok = (cmd: string) => cmd === "cmux capabilities --json" ? '{"capabilities":[]}' : "available";
  const notReady = (cmd: string) => {
    if (cmd === "claude auth status") throw new Error("Not logged in");
    if (cmd === "codex --version" || cmd === "npm install -g @openai/codex") throw new Error("npm ERR! network");
    return ok(cmd);
  };
  // A person: a terminal with no agent marker. Can't tell: no terminal and no marker.
  const run = async (exec: (cmd: string) => string, flags: readonly string[], isTTY = true) => {
    process.exitCode = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    const deps: SetupDeps = {
      platform: "darwin", env: {}, isTTY, exec: vi.fn(exec), readFile: () => null, exists: () => false, writeFile: vi.fn(), mkdirp: vi.fn(),
      routerLineStore: { resolveWithSource: () => ({ value: false, source: "default", defaultValue: false }), set: vi.fn() },
      recordProviders: vi.fn(), daemonBind: () => ({ explicit: false, tailscaleIp: null }),
    };
    await new Command().addCommand(setupCommand(deps)).parseAsync(["node", "rig", "setup", ...flags]);
    const lines = logs.join("\n").split("\n");
    return { exitCode: process.exitCode, logs, lines, said: lines.filter((line) => line.trim()) };
  };
  // The reminder's last whole copy: how many lines from the end it starts, and the non-blank lines just before it, back to
  // the permission menu's last line.
  const lastReminder = (lines: string[]) => {
    const reminder = installingAgentReminderLines();
    for (let at = lines.length - reminder.length; at >= 0; at--) {
      if (reminder.every((line, k) => lines[at + k] === line)) {
        let menuEnd = at - 1;
        while (menuEnd >= 0 && !lines[menuEnd]!.includes("rig setup --policy <")) menuEnd--;
        return { fromEnd: lines.length - at, before: lines.slice(menuEnd + 1, at).filter((line) => line.trim()) };
      }
    }
    return { fromEnd: Number.POSITIVE_INFINITY, before: [] as string[] };
  };

  it("ready: a person's last lines are Setup complete, the next step and, for one provider, the team to ask for", async () => {
    const r = await run(ok, ["--providers", "claude"]);
    expect(r.exitCode).toBeUndefined();
    expect(r.said.slice(-3)).toEqual(["Setup complete.", SETUP_PERSON_NEXT, ADAPT]);
  });

  it("ready, when setup can't tell who reads: the same lines, then the reminder whole and last, within the tail", async () => {
    const r = await run(ok, ["--providers", "claude"], false);
    const end = lastReminder(r.lines);
    expect(end.before).toEqual(["Setup complete.", SETUP_PERSON_NEXT, ADAPT]);
    expect(end.fromEnd).toBe(installingAgentReminderLines().length);
  });

  it("ready with a warning: Setup complete, the warning with its Fix, then the next step", async () => {
    doctor.checks = [{ name: "rig_login_shell", status: "warn",
      message: "rig runs in this shell (/home/sam/.npm-global/bin/rig), but a login shell (zsh -l) doesn't find it.",
      fix: "Add its folder to PATH in ~/.zprofile: export PATH=\"/home/sam/.npm-global/bin:$PATH\", then restart the app." }];
    try {
      const r = await run(ok, ["--providers", "claude"]);
      expect(r.exitCode).toBeUndefined();
      expect(r.said.slice(-5)).toEqual([
        "Setup complete.",
        "Also worth fixing (details above):",
        "  rig_login_shell: Add its folder to PATH in ~/.zprofile: export PATH=\"/home/sam/.npm-global/bin:$PATH\", then restart the app.",
        SETUP_PERSON_NEXT,
        ADAPT,
      ]);
    } finally {
      doctor.checks = [];
    }
  });

  it("not ready: the last lines name each step still to fix with its Fix", async () => {
    const r = await run(notReady, []);
    expect(r.exitCode).toBe(1);
    expect(r.said.slice(-3)).toEqual([
      "Setup isn't complete. Still to fix (details above):",
      "  claude_auth: Run `claude auth login` or open `claude` once to complete authentication, then rerun `rig setup`.",
      "  codex_install: Install Codex with `npm install -g @openai/codex`.",
    ]);
    expect(r.lines.join("\n")).not.toContain(SETUP_PERSON_NEXT);
  });

  // A failed `brew install tmux` records the exec error, which carries the command's whole stderr, and has no Fix. The
  // closing lines give its first line only, so a long diagnostic can't push the reminder out of the tail.
  it("not ready with a long install error: the step's first line in the closing lines, its full message above, the reminder within the tail", async () => {
    const message = ["Command failed: brew install tmux", ...Array.from({ length: 40 }, (_, k) => `Error: brew diagnostic line ${k + 1}`)].join("\n");
    const r = await run((cmd) => {
      if (cmd === "tmux -V") throw new Error("tmux: command not found");
      if (cmd === "brew install tmux") throw new Error(message);
      return ok(cmd);
    }, ["--providers", "claude"], false);
    expect(r.exitCode).toBe(1);
    const end = lastReminder(r.lines);
    expect(end.before).toEqual([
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
      expect(r.logs[0]).not.toMatch(/Setup isn't complete|Still to fix|Also worth fixing|Plan only: no setup changes were made\. Next/);
    }
  });
});

// A first-run journey: someone with Claude Code signed in, and Codex installed but signed out, runs bare `rig setup`, then
// `rig up starter`. Bare setup checks both providers, so Codex's sign-in fails, and it did so before the person met the
// Claude-only route. And `starter` runs its reviewer on Codex, so a Claude-only setup has to say how to get a first team before
// the person reaches `rig up starter`. Both are ordering and wording: no check, readiness or exit status changes.
describe("a single-provider newcomer: the provider choice before the failure, and the team to ask for before rig up starter", () => {
  const signedOut = (...providers: Array<"claude" | "codex">) => (cmd: string) => {
    if (cmd === "cmux capabilities --json") return '{"capabilities":[]}';
    if (providers.includes("codex") && cmd === "codex login status") throw new Error("Not logged in");
    if (providers.includes("claude") && cmd === "claude auth status") throw new Error("Not logged in");
    return "available";
  };
  const run = async (exec: (cmd: string) => string, flags: readonly string[], env: NodeJS.ProcessEnv = {}) => {
    process.exitCode = undefined;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.map(String).join(" ")); });
    const deps: SetupDeps = {
      platform: "darwin", env, isTTY: true, exec: vi.fn(exec), readFile: () => null, exists: () => false, writeFile: vi.fn(), mkdirp: vi.fn(),
      routerLineStore: { resolveWithSource: () => ({ value: false, source: "default", defaultValue: false }), set: vi.fn() },
      recordProviders: vi.fn(), daemonBind: () => ({ explicit: false, tailscaleIp: null }),
    };
    await new Command().addCommand(setupCommand(deps)).parseAsync(["node", "rig", "setup", ...flags]);
    const text = logs.join("\n");
    return { exitCode: process.exitCode, text, said: text.split("\n").filter((line) => line.trim()) };
  };
  const CLAUDE_ROUTE = "Setup isn't complete. Claude Code is ready and Codex isn't: if you use only Claude Code, run rig setup --providers claude, and Codex then reads not selected instead of failed.";

  it("bare rig setup with Codex signed out: the Claude-only route comes before Codex's failure, and the failure stays", async () => {
    const r = await run(signedOut("codex"), []);
    const route = r.text.indexOf("Claude Code is ready and Codex isn't");
    expect(route, "the provider choice names the person's route").toBeGreaterThan(-1);
    expect(route).toBeLessThan(r.text.indexOf("[FAIL] codex_auth"));
    expect(r.text.indexOf("rig setup --providers claude")).toBeLessThan(r.text.indexOf("[FAIL] codex_auth"));
    // Bare setup chose both, so Codex's failure is still reported, and setup still isn't ready.
    expect(r.exitCode).toBe(1);
    expect(r.said.slice(-3)).toEqual([
      CLAUDE_ROUTE,
      "Still to fix (details above):",
      "  codex_auth: Run `codex login` and complete authentication, then rerun `rig setup`.",
    ]);
  });

  it("the same for Codex alone: the Codex-only route, with the person's other choices kept", async () => {
    const r = await run(signedOut("claude"), ["--no-herdr"]);
    expect(r.text.indexOf("Codex is ready and Claude Code isn't")).toBeGreaterThan(-1);
    expect(r.text.indexOf("Codex is ready and Claude Code isn't")).toBeLessThan(r.text.indexOf("[FAIL] claude_auth"));
    expect(r.said.at(-3)).toBe("Setup isn't complete. Codex is ready and Claude Code isn't: if you use only Codex, run rig setup --no-herdr --providers codex, and Claude Code then reads not selected instead of failed.");
  });

  it("an installing agent meets the person's route before the failure too, and its ending is unchanged", async () => {
    const r = await run(signedOut("codex"), [], { CLAUDECODE: "1" });
    const route = r.text.indexOf("Claude Code is ready and Codex isn't. If the person uses only Claude Code,");
    expect(route).toBeGreaterThan(-1);
    expect(route).toBeLessThan(r.text.indexOf("[FAIL] codex_auth"));
    expect(r.text).not.toContain("Setup isn't complete.");
    expect(r.said.slice(-installingAgentReminderLines().length)).toEqual(installingAgentReminderLines());
  });

  it("both ready, or neither: the general provider choice, still before the steps, and no route of its own", async () => {
    const both = await run(signedOut(), []);
    expect(both.text.indexOf("If you use only one, pass it,")).toBeGreaterThan(-1);
    expect(both.text.indexOf("If you use only one, pass it,")).toBeLessThan(both.text.indexOf("[OK] claude_install"));
    expect(both.said.slice(-2)).toEqual(["Setup complete.", SETUP_PERSON_NEXT]);
    const neither = await run(signedOut("claude", "codex"), []);
    expect(neither.text).not.toMatch(/is ready and .* isn't/);
    expect(neither.said.at(-3)).toBe("Setup isn't complete. Still to fix (details above):");
  });

  it("a Claude-only setup: after the next step, the person asks the Operator to adapt starter, before rig up starter", async () => {
    const r = await run(signedOut("codex"), ["--providers", "claude"]);
    expect(r.exitCode).toBeUndefined();
    expect(r.said.slice(-3)).toEqual([
      "Setup complete.",
      SETUP_PERSON_NEXT,
      "Then, for a first team, ask your Operator in Studio to adapt starter to Claude Code: as shipped, starter's reviewer runs on Codex, so rig up starter alone would stop at it.",
    ]);
  });

  it("a Codex-only setup: the same, for starter's Claude Code builder", async () => {
    const r = await run(signedOut("claude"), ["--providers", "codex"]);
    expect(r.exitCode).toBeUndefined();
    expect(r.said.at(-1)).toBe("Then, for a first team, ask your Operator in Studio to adapt starter to Codex: as shipped, starter's builder runs on Claude Code, so rig up starter alone would stop at it.");
  });

  it("both providers chosen: no adaptation, and the next step stays last", async () => {
    const r = await run(signedOut(), ["--providers", "both"]);
    expect(r.said.slice(-2)).toEqual(["Setup complete.", SETUP_PERSON_NEXT]);
    expect(r.text).not.toContain("adapt starter");
  });
});
