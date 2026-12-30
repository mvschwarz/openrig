import { it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore } from "../src/config-store.js";
import { SettingsStore } from "../../daemon/src/domain/user-settings/settings-store.js";
import { defaultWindowDeps, resolveMacosTerminalApp } from "../src/terminal-window.js";

it("the macOS terminal app twins default to automatic and reject unknown values", () => {
  const home = mkdtempSync(join(tmpdir(), "macos-app-setting-"));
  const file = join(home, "config.json");
  const cli = new ConfigStore(file);
  const daemon = new SettingsStore(file);
  try {
    vi.stubEnv("OPENRIG_TERMINAL_MACOS_APP", undefined);
    expect(cli.resolveWithSource("terminal.macos_app")).toMatchObject({ value: "", source: "default" });
    expect(daemon.resolveOne("terminal.macos_app")).toMatchObject({ value: "", source: "default" });
    expect(cli.resolve().terminal.macosApp).toBe("");

    cli.set("terminal.macos_app", "iterm2");
    expect(cli.resolveWithSource("terminal.macos_app")).toMatchObject({ value: "iterm2", source: "file" });
    expect(daemon.resolveOne("terminal.macos_app")).toMatchObject({ value: "iterm2", source: "file" });

    for (const value of ["ghostty", "terminal", ""] as const) {
      cli.set("terminal.macos_app", value);
      expect(cli.get("terminal.macos_app")).toBe(value);
      expect(daemon.resolveOne("terminal.macos_app").value).toBe(value);
    }

    expect(() => cli.set("terminal.macos_app", "warp")).toThrow(
      'Invalid value for terminal.macos_app: must be "", "ghostty", "terminal", or "iterm2", got "warp"',
    );
    expect(() => daemon.set("terminal.macos_app", "kitty")).toThrow(
      'Invalid value for terminal.macos_app: must be "", "ghostty", "terminal", or "iterm2", got "kitty"',
    );

    writeFileSync(file, JSON.stringify({ terminal: { macosApp: "ghostty" } }));
    vi.stubEnv("OPENRIG_TERMINAL_MACOS_APP", "terminal");
    expect(cli.resolveWithSource("terminal.macos_app")).toMatchObject({ value: "terminal", source: "env" });
    expect(daemon.resolveOne("terminal.macos_app")).toMatchObject({ value: "terminal", source: "env" });
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it("a hand-edited non-string file value falls back to automatic detection in both twins", () => {
  const home = mkdtempSync(join(tmpdir(), "macos-app-setting-"));
  const file = join(home, "config.json");
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    vi.stubEnv("OPENRIG_TERMINAL_MACOS_APP", undefined);
    writeFileSync(file, JSON.stringify({ terminal: { macosApp: ["iterm2"] } }));
    expect(new ConfigStore(file).resolveWithSource("terminal.macos_app")).toMatchObject({ value: "", source: "default" });
    expect(new SettingsStore(file).resolveOne("terminal.macos_app")).toMatchObject({ value: "", source: "default" });
    expect(new ConfigStore(file).resolve().terminal.macosApp).toBe("");
  } finally {
    stderr.mockRestore();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it("an explicit env choice still applies when config.json is malformed", () => {
  const home = mkdtempSync(join(tmpdir(), "macos-app-setting-"));
  writeFileSync(join(home, "config.json"), "{not json");
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_TERMINAL_MACOS_APP", "iterm2");
    expect(defaultWindowDeps().macosApp).toBe("iterm2");
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("terminal.macos_app could not be resolved: Config file at"));

    vi.stubEnv("OPENRIG_TERMINAL_MACOS_APP", "warp");
    expect(defaultWindowDeps().macosApp).toBe("");
    vi.stubEnv("OPENRIG_TERMINAL_MACOS_APP", undefined);
    expect(defaultWindowDeps().macosApp).toBe("");
  } finally {
    stderr.mockRestore();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it("resolveMacosTerminalApp accepts only the documented choices", () => {
  expect(resolveMacosTerminalApp("")).toBe("");
  expect(resolveMacosTerminalApp("ghostty")).toBe("ghostty");
  expect(resolveMacosTerminalApp("terminal")).toBe("terminal");
  expect(resolveMacosTerminalApp("iterm2")).toBe("iterm2");
  expect(resolveMacosTerminalApp(undefined)).toBe("");
  expect(() => resolveMacosTerminalApp("warp")).toThrow(/must be "", "ghostty", "terminal", or "iterm2"/);
});
