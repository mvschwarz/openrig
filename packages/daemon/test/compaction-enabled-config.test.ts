// policies.claude_compaction.enabled read from config.json (#4364, first written by Vaishnavi220506): the exact false-like
// spellings turn automatic compaction off, the exact true-like ones on, and any other file value keeps its current effect
// with a warning that the setting should be a JSON boolean. Environment precedence and what `rig config set` accepts are
// unchanged. Both readers (the CLI's ConfigStore and the daemon's SettingsStore) read it the same way.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { ConfigStore } from "../../cli/src/config-store.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { managedCompactionActive } from "../src/adapters/kernel-authority.js";
import type { SessionTransport } from "../src/domain/session-transport.js";

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function configFile(enabled: unknown): string {
  vi.stubEnv("OPENRIG_POLICIES_CLAUDE_COMPACTION_ENABLED", "");
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const home = mkdtempSync(join(tmpdir(), "compaction-config-"));
  homes.push(home);
  const file = join(home, "config.json");
  writeFileSync(file, JSON.stringify({ policies: { claudeCompaction: { enabled } } }));
  return file;
}
const warned = () => vi.mocked(process.stderr.write).mock.calls.map(([line]) => String(line)).join("");
const read = (reader: string, file: string) => reader === "cli"
  ? new ConfigStore(file).resolveWithSource("policies.claude_compaction.enabled")
  : new SettingsStore(file).resolveOne("policies.claude_compaction.enabled");

describe.each(["cli", "daemon"])("%s compaction opt-in from config.json", (reader) => {
  it.each([[false], ["false"], [0], ["0"]])("reads %j as off, from the file, with no warning", (enabled) => {
    expect(read(reader, configFile(enabled))).toMatchObject({ value: false, source: "file" });
    expect(warned()).toBe("");
  });

  it.each([[true], ["true"], [1], ["1"]])("reads %j as on, from the file, with no warning", (enabled) => {
    expect(read(reader, configFile(enabled))).toMatchObject({ value: true, source: "file" });
    expect(warned()).toBe("");
  });

  // Not formats we recommend, but they keep the effect they had before this change: the value itself, as it was read, which
  // OpenRig's own check reads as on and the launcher's strict check as not on (so Claude's own idle compaction stays).
  // The warning says to use a JSON boolean.
  it.each([["yes"], ["FALSE"], [2], [{}], [[]]])("keeps %j as it was, and warns it should be a JSON boolean", (enabled) => {
    expect(read(reader, configFile(enabled))).toMatchObject({ value: enabled, source: "file" });
    expect(warned()).toContain("policies.claude_compaction.enabled");
    expect(warned()).toContain("JSON boolean");
  });

  it.each([[null], [""]])("falls back to off for %j", (enabled) => {
    expect(read(reader, configFile(enabled))).toMatchObject({ value: false, source: "default" });
  });

  it.each([["true", true], ["false", false], ["1", true], ["0", false]] as const)("keeps set's %s coercion", (raw, enabled) => {
    const file = configFile(false);
    const store = reader === "cli" ? new ConfigStore(file) : new SettingsStore(file);
    store.set("policies.claude_compaction.enabled", raw);
    expect(read(reader, file)).toMatchObject({ value: enabled, source: "file" });
  });

  it("keeps an environment opt-in ahead of the file value", () => {
    const file = configFile("false");
    vi.stubEnv("OPENRIG_POLICIES_CLAUDE_COMPACTION_ENABLED", "true");
    expect(read(reader, file)).toMatchObject({ value: true, source: "env" });
    expect(warned()).toBe("");
  });
});

// The launcher turns Claude's own idle compaction off only for a real opt-in: a legacy value isn't one, as before.
it.each([["FALSE", false], ["yes", false], [true, true], ["true", true]] as const)("the launcher reads %j as a managed-compaction opt-in: %s", (enabled, active) => {
  expect(managedCompactionActive(new SettingsStore(configFile(enabled)))).toBe(active);
});

// A value too deeply nested to serialize still reads as it was, with a short warning, never a thrown error.
it("a value too deep to serialize still reads, with a warning naming its type", () => {
  const file = configFile(false);
  // Written by hand: the test can't serialize it either.
  writeFileSync(file, `{"policies":{"claudeCompaction":{"enabled":${"[".repeat(10000)}0${"]".repeat(10000)}}}}`);
  expect(new SettingsStore(file).resolveOne("policies.claude_compaction.enabled").source).toBe("file");
  expect(warned()).toContain("an array");
});

// The warning is printed once per value, not on every policy read.
it("warns once for the same value, not on every read", () => {
  const file = configFile("only-once");
  const store = new SettingsStore(file);
  store.resolveOne("policies.claude_compaction.enabled"); store.resolveOne("policies.claude_compaction.enabled");
  expect(warned().split("only-once").length - 1).toBe(1);
});

it.each([["false"], ["0"]])("does not start automatic compaction for a file containing the string %s", async (enabled) => {
  const file = configFile(enabled);
  const send = vi.fn(async () => ({ ok: true }));
  const enforcer = new ClaudeCompactionEnforcer(new SettingsStore(file), { send } as unknown as SessionTransport, {
    openrigHome: dirname(file), resolveOccupantGeneration: () => "fixture-generation",
  });
  expect(await enforcer.maybeAutoCompact({ sessionName: "builder@rig", runtime: "claude-code", usedPercentage: 99 }))
    .toEqual({ triggered: false, reason: "disabled" });
  expect(send).not.toHaveBeenCalled();
});
