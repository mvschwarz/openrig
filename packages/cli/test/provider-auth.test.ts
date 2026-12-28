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

// A person who signed in with a setup token (CLAUDE_CODE_OAUTH_TOKEN): Claude Code doesn't pass that token to the commands it
// runs, so setup run from its tool can't see the sign-in. The words say so and send them to their own terminal, as the rigs skill
// does; someone not signed in at all still gets claude auth login. Nothing reads or asks for the token.
describe("claude_auth inside Claude Code's tool", () => {
  const notSignedIn = { exec: () => { throw new Error("not logged in"); } };
  const TOKEN_WORDS = "If you signed in with a token, it isn't visible to commands Claude Code runs (Claude Code doesn't pass that token to them): "
    + "run `rig setup` in your own terminal, where your token is set, with the options you used here (such as --providers or --no-herdr), so it "
    + "checks and installs only what you chose. Then restart the daemon the way it's started, keeping its listener and bearer settings: through "
    + "its service if systemd or launchd runs it, with the token in that service's environment, or with `rig daemon stop` and `rig daemon start` "
    + "from that terminal (the team's agents keep running). Seats get the token when your shell's startup files export it; if you set it "
    + "only in that terminal, also add CLAUDE_CODE_OAUTH_TOKEN to the daemon's `recovery.provider_auth_env_allowlist` before starting it, so it "
    + "passes the token to every seat. It's a comma list: keep the names already there. If OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST is set "
    + "where the daemon starts, that list wins, so add the name there; otherwise `rig config get recovery.provider_auth_env_allowlist` shows the "
    + "saved names, and `rig config set recovery.provider_auth_env_allowlist <those names>,CLAUDE_CODE_OAUTH_TOKEN` adds it. Claude seats that "
    + "were already running get the token only once relaunched. This reaches seats on their default Claude login: a seat with its own account "
    + "home signs in through that account and doesn't take the shared token, so sign it in there. Before you stop the daemon, check that the terminal you'll start it from "
    + "also has the other credentials your seats use (the allowlist's other names): a daemon passes only what its own terminal has. "
    + "If you haven't signed in, run `claude auth login` "
    + "or open `claude` once, then rerun `rig setup`.";
  it("inside the tool with no sign-in it can see: names the token case first, and keeps claude auth login for no sign-in", () => {
    const check = checkClaudeAuth(deps({ ...notSignedIn, env: { CLAUDECODE: "1" } }), true);
    expect(check.status).toBe("fail");
    expect(check.fix).toBe(TOKEN_WORDS);
  });
  // The agent may already have started the daemon without the token: then rig daemon start refuses, and the running daemon still
  // lacks it. The words cover that case with a stop first, as doctor's own fix does.
  it("covers a daemon already running: restarted the way it's started, its service or the terminal, and the agents keep running", () => {
    const fix = checkClaudeAuth(deps({ ...notSignedIn, env: { CLAUDECODE: "1" } }), true).fix;
    expect(fix).toContain("restart the daemon the way it's started, keeping its listener and bearer settings");
    expect(fix).toContain("with `rig daemon stop` and `rig daemon start` from that terminal (the team's agents keep running)");
  });
  it("in a terminal with no sign-in: claude auth login, as before", () => {
    expect(checkClaudeAuth(deps({ ...notSignedIn, env: {} }), true).fix).toBe("Run `claude auth login` or open `claude` once to complete authentication, then rerun `rig setup`.");
  });
  it("signed in: unchanged, inside the tool or not", () => {
    for (const env of [{ CLAUDECODE: "1" }, {}]) expect(checkClaudeAuth(deps({ env }), true)).toEqual({ name: "claude_auth", status: "pass", message: "Claude Code authentication available." });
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
