import { describe, it, expect } from "vitest";
import { codexPluginChildEnv } from "../src/adapters/codex-runtime-adapter.js";

/**
 * The Codex CLI child OpenRig runs for its own plugin install must not inherit the daemon's credentials.
 * Codex's own config comes from CODEX_HOME; everything else about the environment is carried over.
 */
describe("codexPluginChildEnv", () => {
  it("keeps ordinary environment variables and sets CODEX_HOME", () => {
    const env = codexPluginChildEnv({ HOME: "/home/u", LANG: "C" }, { codexHome: "/home/u/.codex" });
    expect(env.HOME).toBe("/home/u");
    expect(env.LANG).toBe("C");
    expect(env.CODEX_HOME).toBe("/home/u/.codex");
  });

  it("drops the daemon's own tokens so a plugin subprocess cannot inherit them", () => {
    const env = codexPluginChildEnv({
      OPENRIG_AUTH_BEARER_TOKEN: "bearer",
      OPENRIG_TERMINAL_BEARER_TOKEN: "terminal",
      OPENRIG_ACTIVITY_HOOK_TOKEN: "hook",
      OPENRIG_RELAY_INBOUND_TOKEN: "inbound",
      OPENRIG_RELAY_OUTBOUND_TOKEN: "outbound",
      SLACK_BOT_TOKEN: "slack-bot",
      SLACK_APP_TOKEN: "slack-app",
      HOME: "/home/u",
    }, { codexHome: "/home/u/.codex" });
    expect(env.OPENRIG_AUTH_BEARER_TOKEN).toBeUndefined();
    expect(env.OPENRIG_TERMINAL_BEARER_TOKEN).toBeUndefined();
    expect(env.OPENRIG_ACTIVITY_HOOK_TOKEN).toBeUndefined();
    expect(env.OPENRIG_RELAY_INBOUND_TOKEN).toBeUndefined();
    expect(env.OPENRIG_RELAY_OUTBOUND_TOKEN).toBeUndefined();
    expect(env.SLACK_BOT_TOKEN).toBeUndefined();
    expect(env.SLACK_APP_TOKEN).toBeUndefined();
    expect(env.HOME).toBe("/home/u");
  });

  it("lets the launch PATH override win, as the launch path does today", () => {
    const env = codexPluginChildEnv({ PATH: "/usr/bin" }, { codexHome: "/home/u/.codex", launchPath: "/opt/openrig/bin" });
    expect(env.PATH).toBe("/opt/openrig/bin");
  });

  it("leaves PATH alone when the seat has no launch path", () => {
    const env = codexPluginChildEnv({ PATH: "/usr/bin" }, { codexHome: "/home/u/.codex" });
    expect(env.PATH).toBe("/usr/bin");
  });
});
