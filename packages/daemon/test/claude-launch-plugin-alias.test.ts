import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

type HookSettings = { hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>> };

function relayCounts(settings: HookSettings): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    const count = groups.flatMap(group => group.hooks).filter(hook => hook.command.includes("activity-relay.cjs")).length;
    if (count) counts[event] = count;
  }
  return counts;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.skipIf(process.platform === "win32")("uses the declared core plugin alias as the only activity relay in a fresh project", async () => {
  const root = mkdtempSync(join(tmpdir(), "claude-launch-plugin-alias-"));
  const cwd = join(root, "project");
  const instance = join(root, "openrig");
  const claude = join(root, "claude-fixture");
  const alias = join(root, "my-core-plugin");
  const other = join(root, "other-plugin");
  const settingsOutput = join(root, "received-settings.json");
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("CODEX_HOME", join(root, "codex"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(root, "claude"));
  mkdirSync(cwd);
  mkdirSync(other);
  writeFileSync(claude, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  console.log("2.1.280 (Claude Code)");
} else {
  const args = process.argv.slice(2);
  const setting = args[args.indexOf("--settings") + 1];
  fs.writeFileSync(process.env.FIXTURE_SETTINGS, setting.startsWith("{") ? setting : fs.readFileSync(setting));
}
`, { mode: 0o700 });
  vi.resetModules(); // The daemon captures its instance home at module load.
  const { createDaemon } = await import("../src/startup.js");
  const { db, deps, eventLoopMonitor } = await createDaemon({ dbPath: ":memory:", tmuxExec: async () => "" });
  try {
    const rig = deps.rigRepo.createRig("plugin-alias");
    const node = deps.rigRepo.addNode(rig.id, "worker", { runtime: "claude-code", cwd });
    const adapter = deps.runtimeAdapters?.["claude-code"];
    if (!adapter) throw new Error("Missing Claude runtime adapter");
    const binding = { id: "binding", nodeId: node.id, tmuxSession: "worker", tmuxPane: "%1", tmuxWindow: null,
      cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd, claudeExecutable: claude, claudeActivitySelected: true };
    const core = join(instance, "plugins", "openrig-core");
    symlinkSync(core, alias, "dir");
    const plugin = relayCounts(JSON.parse(readFileSync(join(alias, "hooks", "claude.json"), "utf8")));
    expect(plugin.Stop).toBe(1);
    expect(Object.values(plugin).every(count => count === 1)).toBe(true);

    const projected = await adapter.project({ cwd, runtime: "claude-code", conflicts: [], noOps: [], diagnostics: [],
      startup: { files: [], actions: [] }, entries: [{ category: "runtime_resource", resourceType: "claude_activity_hooks",
        effectiveId: "activity", classification: "safe_projection", sourceSpec: "shared", sourcePath: core,
        resourcePath: "activity", absolutePath: core }] }, binding);
    expect(projected.projected).toContain("activity");
    let declared = alias;
    vi.spyOn(deps.tmuxAdapter, "getSessionEnv").mockImplementation(async (_session, key) =>
      key === "CLAUDE_CODE_PLUGIN_DIRS" ? declared : undefined);
    vi.spyOn(deps.tmuxAdapter, "sendShellCommand").mockImplementation(async (_session, command) => {
      execFileSync("/bin/sh", ["-c", command], { cwd, timeout: 5000, env: { HOME: root, FIXTURE_SETTINGS: settingsOutput } });
      return { ok: true };
    });
    const launch = async (launched: typeof binding & { claudeSideload?: boolean } = binding) => {
      expect(await adapter.launchHarness(launched, { name: "worker" })).toMatchObject({ ok: true });
      expect(existsSync(join(cwd, ".claude", "settings.local.json"))).toBe(false);
      return relayCounts(JSON.parse(readFileSync(settingsOutput, "utf8")));
    };
    expect(await launch()).toEqual({});
    declared = other;
    expect(await launch()).toEqual(plugin);
    // #3245: a launch with launch.claude_sideload off loads no core plugin, whatever the session still names (an in-place
    // restart reads it before its respawn removes it), so it keeps OpenRig's own relay.
    declared = alias;
    expect(await launch({ ...binding, claudeSideload: false })).toEqual(plugin);
  } finally {
    eventLoopMonitor.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
