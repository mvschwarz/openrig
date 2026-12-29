import { describe, expect, it } from "vitest";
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
  const calls: Array<{ cmd: string; opts?: { timeoutMs?: number } }> = [];
  // What execSync throws: a command that ran and exited non-zero carries its status; a timeout carries ETIMEDOUT and the signal, no status;
  // a shell that couldn't start carries its spawn error's code.
  const failed = (fields: Record<string, unknown>) => Object.assign(new Error("Command failed: claude auth status"), fields);
  const NOT_SIGNED_IN = { status: 1, signal: null };
  const TIMED_OUT = { code: "ETIMEDOUT", status: null, signal: "SIGTERM" };
  const shellDeps = (env: NodeJS.ProcessEnv, loginShellSignedIn: boolean, loginShellFails: Record<string, unknown> = NOT_SIGNED_IN) => {
    calls.length = 0;
    return deps({ env, exec: (cmd: string, opts?: { timeoutMs?: number }) => {
      calls.push({ cmd, ...(opts ? { opts } : {}) });
      if (cmd === "claude auth status") throw failed(NOT_SIGNED_IN);
      if (!loginShellSignedIn) throw failed(loginShellFails);
      return "";
    } });
  };
  const LOGIN_WORDS = "Claude Code isn't signed in here or in a new terminal on this machine, which is where your team's agents start. "
    + "If you signed in with a token (claude setup-token), Claude Code doesn't pass it to the commands it runs. In your own terminal, add "
    + "`export CLAUDE_CODE_OAUTH_TOKEN=<your token>` to your shell's startup file (such as ~/.bashrc or ~/.zshrc), then run `rig setup` again. "
    + "Otherwise, run `claude auth login` (or open `claude` once), then run `rig setup` again.";
  it("a token in the shell's startup files: passes, and says that's where the team's agents get it", () => {
    const check = checkClaudeAuth(shellDeps({ CLAUDECODE: "1", SHELL: "/bin/bash" }, true), true);
    expect(check).toEqual({ name: "claude_auth", status: "pass",
      message: "Claude Code is signed in for new terminals on this machine (your shell's startup files sign it in), which is where your team's agents start." });
    expect(calls.map((c) => c.cmd)).toEqual(["claude auth status", "exec /bin/bash -lic 'claude auth status' </dev/null"]);
    expect(calls[1]?.opts?.timeoutMs).toBe(15_000);
  });
  it("outside Claude Code too: a terminal that isn't signed in but whose new terminals are passes the same way", () => {
    expect(checkClaudeAuth(shellDeps({ SHELL: "/usr/bin/zsh" }, true), true).status).toBe("pass");
    expect(calls[1]?.cmd).toBe("exec /usr/bin/zsh -lic 'claude auth status' </dev/null");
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
      + "in your own terminal, check that your shell's startup file (such as ~/.bashrc or ~/.zshrc) has `export CLAUDE_CODE_OAUTH_TOKEN=<your token>`, "
      + "then run `rig setup` there. Otherwise, run `claude auth login` (or open `claude` once), then run `rig setup` again.");
    expect(check.fix).not.toMatch(/or in a new terminal/);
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
    for (const fails of [{ code: "ENOENT", status: null, signal: null }, { status: 127, signal: null }, { status: null, signal: "SIGKILL" }]) {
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
