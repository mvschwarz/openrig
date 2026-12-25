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
