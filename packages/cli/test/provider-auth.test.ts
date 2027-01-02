import { describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkClaudeAuth,
  checkCodexAuth,
  checkProviderReadiness,
  selectCodexProviderAuth,
  type ProviderAuthDeps,
} from "../src/provider-auth.js";

const deps = (overrides: Partial<ProviderAuthDeps> = {}): ProviderAuthDeps => ({
  exec: () => "",
  readFile: () => null,
  env: {},
  ...overrides,
});

describe("selectCodexProviderAuth", () => {
  it("falls back to openai-login when config is missing or unparsable", () => {
    expect(selectCodexProviderAuth(null)).toEqual({ kind: "openai-login" });
    expect(selectCodexProviderAuth("not = [toml")).toMatchObject({
      kind: "openai-login",
      unresolved: expect.stringContaining("could not be parsed"),
    });
  });

  it("falls back when a legacy profile is selected", () => {
    const result = selectCodexProviderAuth('profile = "legacy"\nmodel_provider = "x"\n');
    expect(result).toMatchObject({
      kind: "openai-login",
      unresolved: expect.stringContaining("legacy profile"),
    });
  });

  it("selects env-key only for explicit requires_openai_auth=false with a valid env_key", () => {
    const config = [
      'model_provider = "custom"',
      "[model_providers.custom]",
      "requires_openai_auth = false",
      'env_key = "CUSTOM_TOKEN"',
    ].join("\n");
    expect(selectCodexProviderAuth(config)).toEqual({
      kind: "env-key",
      providerId: "custom",
      envKey: "CUSTOM_TOKEN",
    });
    expect(selectCodexProviderAuth(config.replace("false", "true"))).toEqual({ kind: "openai-login" });
    expect(selectCodexProviderAuth(config.replace("CUSTOM_TOKEN", "9BAD-KEY"))).toEqual({ kind: "openai-login" });
  });
});

// The person's own terminals are where the team's seats start: a token exported in the shell's startup files reaches them, even when
// Claude Code (which never passes CLAUDE_CODE_OAUTH_TOKEN to the commands it runs) ran rig setup. So a sign-in check that fails here
// asks once more through the person's login shell, as a new terminal would, and passes when that finds the sign-in.
describe("claude_auth through the login shell", () => {
  const calls: Array<{ cmd: string; opts?: { timeoutMs?: number; forceKill?: boolean } }> = [];
  // What execSync throws: a command that ran and exited non-zero carries its status; a timeout carries ETIMEDOUT and the signal, no status;
  // a shell that couldn't start carries its spawn error's code.
  const failed = (fields: Record<string, unknown>) => Object.assign(new Error("Command failed: claude auth status"), fields);
  const NOT_SIGNED_IN = { status: 1, signal: null };
  const TIMED_OUT = { code: "ETIMEDOUT", status: null, signal: "SIGTERM" };
  // The new terminal's command prints `<nonce>=<claude's status>` only after claude returns; the shell itself then exits 0. A shell that
  // didn't reach the command (a startup file's exit, a spawn error) prints no such line, so nothing is claimed for claude.
  const markOf = (cmd: string) => /echo (openrig-claude-status-[0-9a-f]{16})=\$openrig_status/.exec(cmd)?.[1] ?? "";
  const shellDeps = (env: NodeJS.ProcessEnv, loginShellSignedIn: boolean, loginShellFails: Record<string, unknown> = NOT_SIGNED_IN) => {
    calls.length = 0;
    return deps({ env, exec: (cmd: string, opts?: { timeoutMs?: number; forceKill?: boolean }) => {
      calls.push({ cmd, ...(opts ? { opts } : {}) });
      if (cmd === "claude auth status") throw failed(NOT_SIGNED_IN);
      if (loginShellSignedIn) return `Logged in\n${markOf(cmd)}=0\n`;
      if (loginShellFails === NOT_SIGNED_IN) return `Not logged in\n${markOf(cmd)}=1\n`;
      throw failed(loginShellFails);
    } });
  };
  const reEscape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // claude's status is kept before the line is printed, and the line starts on its own, after anything a startup file printed.
  const NEW_TERMINAL = (shell: string) => new RegExp(`^exec ${reEscape(shell)} -lic 'claude auth status >/dev/null 2>&1; openrig_status=\\$\\?; echo; echo openrig-claude-status-[0-9a-f]{16}=\\$openrig_status' </dev/null$`);
  const LOGIN_WORDS = "Claude Code isn't signed in here or in a new terminal on this machine, which is where your team's agents start. "
    + "If you signed in with a token (claude setup-token), Claude Code doesn't pass it to the commands it runs. In your own terminal, add "
    + "`export CLAUDE_CODE_OAUTH_TOKEN=<your token>` to your shell's startup file (the one a new terminal reads: ~/.zshrc for zsh; for bash, the first of ~/.bash_profile, ~/.bash_login or ~/.profile that you already have, or ~/.bashrc if that file sources it), then run `rig setup` again. "
    + "Otherwise, run `claude auth login` (or open `claude` once), then run `rig setup` again.";
  it("a token in the shell's startup files: passes, and says that's where the team's agents get it", () => {
    const check = checkClaudeAuth(shellDeps({ CLAUDECODE: "1", SHELL: "/bin/bash" }, true), true);
    expect(check).toEqual({ name: "claude_auth", status: "pass",
      message: "Claude Code is signed in for new terminals on this machine (your shell's startup files sign it in), which is where your team's agents start." });
    expect(calls[0]?.cmd).toBe("claude auth status"); expect(calls[1]?.cmd).toMatch(NEW_TERMINAL("/bin/bash")); expect(calls).toHaveLength(2);
    expect(calls[1]?.opts?.timeoutMs).toBe(15_000);
    expect(calls[1]?.opts?.forceKill).toBe(true);   // an interactive shell ignores the timeout's SIGTERM
  });
  it("outside Claude Code too: a terminal that isn't signed in but whose new terminals are passes the same way", () => {
    expect(checkClaudeAuth(shellDeps({ SHELL: "/usr/bin/zsh" }, true), true).status).toBe("pass");
    expect(calls[1]?.cmd).toMatch(NEW_TERMINAL("/usr/bin/zsh"));
  });
  it("signed in directly: one check, no login shell", () => {
    calls.length = 0;
    const check = checkClaudeAuth(deps({ env: { CLAUDECODE: "1", SHELL: "/bin/bash" }, exec: (cmd: string) => { calls.push({ cmd }); return ""; } }), true);
    expect(check.message).toBe("Claude Code authentication available.");
    expect(calls).toHaveLength(1);
  });
  it("a shell it doesn't know, or one that isn't a plain absolute path: no second check", () => {
    for (const SHELL of ["fish", "/usr/bin/fish", "/bin/ba sh", "/bin/bash;id", "", undefined]) {
      expect(checkClaudeAuth(shellDeps({ SHELL }, true), true).status).toBe("fail");
      expect(calls).toHaveLength(1);
    }
  });
  it("inside Claude Code, with no sign-in in a new terminal either: the token step for the startup file, or claude auth login", () => {
    const check = checkClaudeAuth(shellDeps({ CLAUDECODE: "1", SHELL: "/bin/bash" }, false), true);
    expect(check.status).toBe("fail");
    expect(check.fix).toBe(LOGIN_WORDS);
    expect(check.fix).not.toMatch(/allowlist|daemon stop|daemon start/);
  });
  // The words follow what was actually checked. Only a new terminal that ran claude and heard "not signed in" is said to be not signed in;
  // one that didn't answer in time is unknown; one that wasn't asked isn't mentioned.
  it("inside Claude Code, when the new terminal didn't answer in 15 s: whether it's signed in there isn't known, never 'not signed in'", () => {
    const check = checkClaudeAuth(shellDeps({ CLAUDECODE: "1", SHELL: "/bin/zsh" }, false, TIMED_OUT), true);
    expect(check.status).toBe("fail");
    expect(check.fix).toBe("Claude Code isn't signed in here. A new terminal on this machine, which is where your team's agents start, didn't answer in 15 s, "
      + "so whether it's signed in there isn't known. If you signed in with a token (claude setup-token), Claude Code doesn't pass it to the commands it runs: "
      + "in your own terminal, check that your shell's startup file (the one a new terminal reads: ~/.zshrc for zsh; for bash, the first of ~/.bash_profile, ~/.bash_login or ~/.profile that you already have, or ~/.bashrc if that file sources it) has `export CLAUDE_CODE_OAUTH_TOKEN=<your token>`, "
      + "then run `rig setup` there. Otherwise, run `claude auth login` (or open `claude` once), then run `rig setup` again.");
    expect(check.fix).not.toMatch(/or in a new terminal/);
  });
  // A timeout can come after claude has already answered: something the startup file left running holds the output open. The status line
  // it printed still counts; only a timeout with no complete status line is "didn't answer".
  it.each([
    ["a complete signed-in line", (m: string) => `Logged in\n${m}=0\n`, "pass", /^$/],
    ["a complete not-signed-in line", (m: string) => `\n${m}=1\n`, "fail", /^Claude Code isn't signed in here or in a new terminal/],
    ["no status line", () => "Welcome back\n", "fail", /didn't answer in 15 s/],
    ["half a status line", (m: string) => `\n${m}=`, "fail", /didn't answer in 15 s/],
  ] as const)("a new terminal that timed out after printing %s: read as printed", (_name, printed, status, fix) => {
    calls.length = 0;
    const check = checkClaudeAuth(deps({ env: { CLAUDECODE: "1", SHELL: "/bin/zsh" }, exec: (cmd: string, opts?: { timeoutMs?: number; forceKill?: boolean }) => {
      calls.push({ cmd, ...(opts ? { opts } : {}) });
      if (cmd === "claude auth status") throw failed(NOT_SIGNED_IN);
      throw failed({ ...TIMED_OUT, stdout: printed(markOf(cmd)) });
    } }), true);
    expect(check.status).toBe(status);
    expect(check.fix ?? "").toMatch(fix);
  });
  const NOT_ASKED_WORDS = "Claude Code isn't signed in here. If you signed in with a token (claude setup-token), Claude Code doesn't pass it to the commands it runs: "
    + "run `rig setup` from your own terminal instead, after adding `export CLAUDE_CODE_OAUTH_TOKEN=<your token>` to your shell's startup file if it isn't there, "
    + "so your team's agents get it too. Otherwise, run `claude auth login` (or open `claude` once), then run `rig setup` again.";
  it("inside Claude Code, with a shell it doesn't ask (fish, say): no claim about a new terminal at all", () => {
    const check = checkClaudeAuth(shellDeps({ CLAUDECODE: "1", SHELL: "/usr/bin/fish" }, true), true);
    expect(calls).toHaveLength(1);
    expect(check.fix).toBe(NOT_ASKED_WORDS);
    expect(check.fix).not.toMatch(/new terminal/);
  });
  it("inside Claude Code, when the new terminal couldn't be asked (its shell didn't start, or claude isn't found there): no claim either", () => {
    for (const fails of [{ code: "ENOENT", status: null, signal: null }, { status: 127, signal: null }, { status: null, signal: "SIGKILL" },
      // A startup file that exits (0 or 1) before the command: the shell's status, with no line from claude. Never read as claude's answer.
      { status: 0, signal: null, stdout: "" }, { status: 1, signal: null, stdout: "" }]) {
      expect(checkClaudeAuth(shellDeps({ CLAUDECODE: "1", SHELL: "/bin/bash" }, false, fails), true).fix).toBe(NOT_ASKED_WORDS);
    }
  });
  it("in a terminal with no sign-in anywhere: claude auth login, as before", () => {
    expect(checkClaudeAuth(shellDeps({ SHELL: "/bin/bash" }, false), true).fix).toBe("Run `claude auth login` or open `claude` once to complete authentication, then rerun `rig setup`.");
  });
});

describe("checkClaudeAuth and checkCodexAuth", () => {
  it("passes when the installed CLI auth probe succeeds", () => {
    expect(checkClaudeAuth(deps(), true).status).toBe("pass");
    expect(checkCodexAuth(deps(), true).status).toBe("pass");
  });

  it("fails with the probe error text when auth probe throws", () => {
    const failing = deps({ exec: () => { throw new Error("not logged in"); } });
    expect(checkClaudeAuth(failing, true)).toMatchObject({ status: "fail" });
    expect(checkClaudeAuth(failing, true).message).toContain("not logged in");
    expect(checkCodexAuth(failing, true).message).toContain("not logged in");
  });

  it("skips when the CLI is not installed", () => {
    expect(checkClaudeAuth(deps(), false).status).toBe("skipped");
    expect(checkCodexAuth(deps(), false).status).toBe("skipped");
  });

  it("uses the env-key branch without calling codex login status", () => {
    let execCalls = 0;
    const config = [
      'model_provider = "custom"',
      "[model_providers.custom]",
      "requires_openai_auth = false",
      'env_key = "CUSTOM_TOKEN"',
    ].join("\n");
    const withKey = deps({
      exec: () => { execCalls += 1; return ""; },
      readFile: () => config,
      env: { CUSTOM_TOKEN: "present", CODEX_HOME: "/fixture-codex" },
    });
    expect(checkCodexAuth(withKey, true).status).toBe("pass");
    expect(execCalls).toBe(0);

    const withoutKey = deps({ readFile: () => config, env: { CODEX_HOME: "/fixture-codex" } });
    expect(checkCodexAuth(withoutKey, true)).toMatchObject({ status: "fail" });
    expect(checkCodexAuth(withoutKey, true).message).toContain("CUSTOM_TOKEN");
  });
});

describe("checkProviderReadiness", () => {
  it("skips unselected providers by recorded choice", () => {
    const checks = checkProviderReadiness(deps(), "claude");
    expect(checks.filter((check) => check.name.startsWith("codex_")).every((check) => check.status === "skipped")).toBe(true);
    expect(checks.find((check) => check.name === "claude_auth")?.status).toBe("pass");
  });

  it("treats status 127 as missing and downgrades it only when no choice is recorded and another runtime passes", () => {
    const missingClaude = deps({
      exec: (cmd: string) => {
        if (cmd.startsWith("claude")) throw Object.assign(new Error("missing"), { status: 127 });
        return "";
      },
    });
    const checks = checkProviderReadiness(missingClaude, "");
    expect(checks.find((check) => check.name === "claude_install")).toMatchObject({ status: "skipped" });
    expect(checks.find((check) => check.name === "codex_install")?.status).toBe("pass");
  });

  it("keeps a missing install as fail when a provider choice is recorded", () => {
    const missingClaude = deps({
      exec: (cmd: string) => {
        if (cmd.startsWith("claude")) throw Object.assign(new Error("missing"), { status: 127 });
        return "";
      },
    });
    const checks = checkProviderReadiness(missingClaude, "claude,codex");
    expect(checks.find((check) => check.name === "claude_install")?.status).toBe("fail");
  });
});

// The same check against a real shell: /bin/zsh with a disposable ZDOTDIR, and a fake `claude` that logs each run. A startup file's own
// exit (0 or 1) must never be read as claude's answer; only a run of claude says signed in or not.
// Each shell's own startup files, in a disposable home: `first` is read before anything the system adds, and `last` puts the fake
// claude first on PATH after the system's own files (macOS's path_helper reorders PATH), so a real claude on the machine never answers.
const REAL_SHELLS = [
  { shell: "/bin/zsh", first: ".zshenv", last: ".zshrc", env: (dir: string) => ({ ZDOTDIR: dir }) },
  { shell: "/bin/bash", first: ".bash_profile", last: ".bash_profile", env: () => ({}) },
].filter((s) => existsSync(s.shell));

describe.skipIf(REAL_SHELLS.length === 0).each(REAL_SHELLS)("claude_auth through a real login shell, $shell (disposable home, fake claude)", ({ shell, first, last, env: shellEnv }) => {
  // cap: a shorter bound than the check's 15 s, for the cases that must hit it. claude: what the stand-in does after it logs its run.
  const setup = (startup: string, { cap = 0, claude = `[ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] && exit 0\nexit 1\n` } = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "rig-authshell-")), bin = path.join(dir, "bin"), log = path.join(dir, "claude.log");
    mkdirSync(bin);
    // Signed in only where the startup file exported the token (as a new terminal would), else "not logged in" (exit 1).
    writeFileSync(path.join(bin, "claude"), `#!/bin/sh\necho ran >> "${log}"\n${claude}`);
    chmodSync(path.join(bin, "claude"), 0o755);
    const onPath = `export PATH="${bin}:$PATH"\n`;
    if (first === last) writeFileSync(path.join(dir, first), startup + onPath);
    else { writeFileSync(path.join(dir, first), startup); writeFileSync(path.join(dir, last), onPath); }
    const env = { HOME: dir, ...shellEnv(dir), SHELL: shell, CLAUDECODE: "1", PATH: `${bin}:/usr/bin:/bin` };
    // The same options setup's and doctor's runners give execSync, forceKill included.
    const real = deps({ env, exec: (cmd: string, opts?: { timeoutMs?: number; forceKill?: boolean }) => execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], env,
      timeout: cap || (opts?.timeoutMs ?? 30_000), ...(opts?.forceKill ? { killSignal: "SIGKILL" as const } : {}) }) });
    const runs = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);
    return { check: () => checkClaudeAuth(real, true), runs, done: () => rmSync(dir, { recursive: true, force: true }) };
  };
  it("an ordinary startup: claude runs in the new terminal and its 'not signed in' is said", () => {
    const s = setup("");
    try { const c = s.check(); expect(c.status).toBe("fail"); expect(c.fix).toMatch(/^Claude Code isn't signed in here or in a new terminal/); expect(s.runs()).toBe(2); } finally { s.done(); }
  });
  it("a startup file that exports the token: claude runs there and says signed in", () => {
    const s = setup("export CLAUDE_CODE_OAUTH_TOKEN=test-only\n");
    try { expect(s.check().status).toBe("pass"); expect(s.runs()).toBe(2); } finally { s.done(); }
  });
  it("a startup file that exits 0 before the command: claude never ran there, so not signed in (never 'signed in')", () => {
    const s = setup("exit 0\n");
    try { const c = s.check(); expect(c.status).toBe("fail"); expect(c.fix).not.toMatch(/or in a new terminal/); expect(c.fix).toMatch(/run `rig setup` from your own terminal instead/); expect(s.runs()).toBe(1); } finally { s.done(); }
  });
  it("a startup file that exits 1 before the command: claude never ran there, so nothing is claimed (never 'not signed in')", () => {
    const s = setup("exit 1\n");
    try { const c = s.check(); expect(c.fix).not.toMatch(/or in a new terminal/); expect(c.fix).toMatch(/run `rig setup` from your own terminal instead/); expect(s.runs()).toBe(1); } finally { s.done(); }
  });
  // An interactive shell ignores SIGTERM, the timeout's default: the check kills it outright, so a startup file that never ends, or a claude
  // that hangs, still ends at the bound (here 800 ms in place of 15 s) and says it didn't answer, never blocking setup or doctor.
  it("a startup file that never finishes: the new terminal is ended at its bound, and the check says it didn't answer", () => {
    const s = setup("while :; do :; done\n", { cap: 800 });
    try { const t0 = Date.now(), c = s.check(); expect(Date.now() - t0).toBeLessThan(5_000); expect(c.status).toBe("fail"); expect(c.fix).toMatch(/didn't answer in 15 s/); expect(s.runs()).toBe(1); } finally { s.done(); }
  });
  it("a startup file that prints without a newline: claude's status line still starts on its own and is read", () => {
    const s = setup("printf 'Welcome back'\n");
    try { const c = s.check(); expect(c.status).toBe("fail"); expect(c.fix).toMatch(/^Claude Code isn't signed in here or in a new terminal/); expect(s.runs()).toBe(2); } finally { s.done(); }
  });
  it("a startup file that leaves something holding the output: claude's answer, already printed, still counts at the bound", () => {
    const s = setup("export CLAUDE_CODE_OAUTH_TOKEN=test-only\n(sleep 5 &)\n", { cap: 800 });
    try { const t0 = Date.now(), c = s.check(); expect(Date.now() - t0).toBeLessThan(5_000); expect(c.status).toBe("pass"); } finally { s.done(); }
  });
  it("a claude that hangs in the new terminal: ended at the bound too, since only the shell holds the output", () => {
    const s = setup("", { cap: 800, claude: "sleep 30\n" });
    try { const t0 = Date.now(), c = s.check(); expect(Date.now() - t0).toBeLessThan(5_000); expect(c.fix).toMatch(/didn't answer in 15 s/); } finally { s.done(); }
  });
});
