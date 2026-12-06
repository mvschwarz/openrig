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

describe.each(["cli", "daemon"])("%s compaction opt-in from config.json", (reader) => {
  it.each([["false"], ["true"], [0], [1], [[]], [{}]])("rejects a non-boolean enabled value: %j", (enabled) => {
    const file = configFile(enabled);
    const result = reader === "cli" ? new ConfigStore(file).resolveWithSource("policies.claude_compaction.enabled")
      : new SettingsStore(file).resolveOne("policies.claude_compaction.enabled");
    expect(result).toMatchObject({ value: false, source: "default" });
    expect(process.stderr.write).toHaveBeenCalled();
  });

  it.each([false, true])("preserves the JSON boolean %s", (enabled) => {
    const file = configFile(enabled);
    const result = reader === "cli" ? new ConfigStore(file).resolveWithSource("policies.claude_compaction.enabled")
      : new SettingsStore(file).resolveOne("policies.claude_compaction.enabled");
    expect(result).toMatchObject({ value: enabled, source: "file" });
  });

  it.each([["true", true], ["false", false], ["1", true], ["0", false]] as const)("preserves set's %s coercion", (raw, enabled) => {
    const file = configFile(false);
    const store = reader === "cli" ? new ConfigStore(file) : new SettingsStore(file);
    store.set("policies.claude_compaction.enabled", raw);
    expect(new SettingsStore(file).resolveOne("policies.claude_compaction.enabled"))
      .toMatchObject({ value: enabled, source: "file" });
  });

  it("keeps a valid environment opt-in ahead of an invalid file value", () => {
    const file = configFile("false");
    vi.stubEnv("OPENRIG_POLICIES_CLAUDE_COMPACTION_ENABLED", "true");
    const result = reader === "cli" ? new ConfigStore(file).resolveWithSource("policies.claude_compaction.enabled")
      : new SettingsStore(file).resolveOne("policies.claude_compaction.enabled");
    expect(result).toMatchObject({ value: true, source: "env" });
    expect(process.stderr.write).not.toHaveBeenCalled();
  });
});

it("does not start automatic compaction for a file containing the string false", async () => {
  const file = configFile("false");
  const send = vi.fn(async () => ({ ok: true }));
  const enforcer = new ClaudeCompactionEnforcer(new SettingsStore(file), { send } as unknown as SessionTransport, {
    openrigHome: dirname(file), resolveOccupantGeneration: () => "fixture-generation",
  });
  expect(await enforcer.maybeAutoCompact({ sessionName: "builder@rig", runtime: "claude-code", usedPercentage: 99 }))
    .toEqual({ triggered: false, reason: "disabled" });
  expect(send).not.toHaveBeenCalled();
});
