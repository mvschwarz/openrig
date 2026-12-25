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

  // Not formats we recommend, but they were on before this change and stay on; the warning says to use a JSON boolean.
  it.each([["yes"], ["FALSE"], [2], [{}], [[]]])("keeps %j on, as before, and warns it should be a JSON boolean", (enabled) => {
    expect(read(reader, configFile(enabled))).toMatchObject({ value: true, source: "file" });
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
