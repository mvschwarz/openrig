import { describe, expect, it } from "vitest";
import { join } from "node:path";
import {
  diagnoseRuntimePosture,
  observeClaudePermission,
  observeCodexSandbox,
  observePiResourceTrust,
  parseClaudePermissionModes,
  renderPermissionDriftSummary,
  type PermissionDriftFs,
} from "../src/domain/permission-drift.js";

function fsFixture(files: Record<string, string | Error>, cwdReadable: boolean | null = true): PermissionDriftFs {
  return {
    readFile(path) {
      const value = files[path];
      if (value === undefined) {
        const err = new Error(`missing: ${path}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      if (value instanceof Error) throw value;
      return value;
    },
    cwdReadable: () => cwdReadable,
    commandAvailable: () => true,
    claudePermissionModes: () => ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"],
  };
}

const cwd = "/tmp/w3-project";
const settingsPath = join(cwd, ".claude", "settings.local.json");

describe("applied launch observations retain the emitted argument value", () => {
  it("preserves Claude permission vocabulary", () => {
    expect(observeClaudePermission("--permission-mode acceptEdits")).toEqual({
      runtime: "claude-code",
      axis: "permission",
      state: "observed",
      value: "acceptEdits",
      reason: "emitted_launch_arguments",
    });
    expect(observeClaudePermission("--dangerously-skip-permissions").value).toBe("bypassPermissions");
  });

  it("preserves Codex sandbox vocabulary and refuses to guess named-profile semantics", () => {
    expect(observeCodexSandbox(" -s workspace-write")).toMatchObject({ axis: "sandbox", state: "observed", value: "workspace-write" });
    expect(observeCodexSandbox(" -s danger-full-access")).toMatchObject({ axis: "sandbox", state: "observed", value: "danger-full-access" });
    expect(observeCodexSandbox(" -p cautious")).toMatchObject({ axis: "sandbox", state: "unknown", value: null, reason: "named_profile_unresolved" });
  });

  it("preserves Pi resource-trust vocabulary and never calls it permission", () => {
    const observation = observePiResourceTrust("approve");
    expect(observation).toEqual({ runtime: "pi", axis: "resource_trust", state: "observed", value: "approve" });
    expect(JSON.stringify(observation)).not.toMatch(/permission/i);
  });
});

describe("read-only configuration comparison and unknown native enforcement", () => {
  it("derives Claude permission vocabulary from the live help shape", () => {
    expect(parseClaudePermissionModes([
      "--permission-mode <mode>  Permission mode to use",
      "  (choices: \"acceptEdits\", \"auto\", \"bypassPermissions\",",
      "  \"manual\", \"dontAsk\", \"plan\")",
    ].join("\n"))).toEqual(["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"]);
    expect(parseClaudePermissionModes("no permission surface")).toBeNull();
  });

  it.each([
    '  --output-format <format>  Output format (choices: "default", "json")',
    '  -o, --output-format <format>  Output format\n      (choices: "default", "json")',
    '    -o <format>  Output format (choices: "default", "json")',
  ])("ignores the choices for the next help option (%s)", option => {
    const help = ['  --permission-mode <mode>  Permission mode', option].join("\n");
    expect(parseClaudePermissionModes(help)).toBeNull();
  });

  it("ignores choices in a less indented help section", () => {
    const help = [
      '  --permission-mode <mode>  Permission mode',
      'Commands:',
      '    inspect <format>  Output format (choices: "json", "text")',
    ].join("\n");
    expect(parseClaudePermissionModes(help)).toBeNull();
  });

  it("does not complete an unfinished permission choice list with the next option", () => {
    const help = [
      '  --permission-mode <mode>  Permission mode (choices: "manual",',
      '  --output-format <format>  Output format (choices: "default", "json")',
    ].join("\r\n");
    expect(parseClaudePermissionModes(help)).toBeNull();
  });

  it("returns unknown for a permission list with an unquoted choice", () => {
    const help = '  --permission-mode <mode>  Permission mode (choices: "auto", manual, "plan")';
    expect(parseClaudePermissionModes(help)).toBeNull();
  });

  it("reads a complete option with a separate default annotation", () => {
    expect(parseClaudePermissionModes('  --permission-mode <mode>  Permission mode (choices: "auto", "manual", default: "manual")'))
      .toEqual(["auto", "manual"]);
  });

  it("reports a manual file default separately from the managed launch mode", () => {
    const diagnostic = diagnoseRuntimePosture({
      runtime: "claude-code",
      cwd,
      applied: observeClaudePermission("--permission-mode acceptEdits"),
      fs: fsFixture({
        [settingsPath]: JSON.stringify({ permissions: { defaultMode: "manual", allow: ["Read(.)"], deny: ["Read(/tmp/**)"] } }),
      }),
    });

    expect(diagnostic.transport.state).toBe("healthy");
    expect(diagnostic.cwdRead.state).toBe("visible");
    expect(diagnostic.commandPath.state).toBe("available");
    expect(diagnostic.configuration).toMatchObject({
      comparison: "aligned",
      expected: "acceptEdits",
      sourcePath: settingsPath,
    });
    expect(diagnostic.configuration?.observed).toEqual({
      defaultMode: "manual",
      allow: ["Read(.)"],
      ask: [],
      deny: ["Read(/tmp/**)"],
    });
  });

  it.each([{}, { permissions: {} }, { permissions: { defaultMode: "auto" } }, { permissions: { defaultMode: "denyAll" } }])(
    "accepts readable settings under the explicit managed launch mode: %j", settings => {
      const diagnostic = diagnoseRuntimePosture({ runtime: "claude-code", cwd,
        applied: observeClaudePermission("--permission-mode acceptEdits"),
        fs: fsFixture({ [settingsPath]: JSON.stringify(settings) }) });
      expect(diagnostic.configuration).toMatchObject({ comparison: "aligned", expected: "acceptEdits",
        reason: "emitted_launch_arguments" });
      expect(diagnostic.configuration?.observed?.defaultMode).toBe(settings.permissions?.defaultMode ?? "acceptEdits");
      expect(diagnostic.enforcement).toMatchObject({ state: "unknown", reason: "native_permission_effect_unverified" });
    });

  it("reports a matching Claude defaultMode as aligned", () => {
    const diagnostic = diagnoseRuntimePosture({
      runtime: "claude-code",
      cwd,
      applied: observeClaudePermission("--permission-mode acceptEdits"),
      fs: fsFixture({ [settingsPath]: JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }) }),
    });
    expect(diagnostic.configuration).toMatchObject({ comparison: "aligned", expected: "acceptEdits" });
    expect(diagnostic.enforcement).toMatchObject({ state: "unknown", effective: null });
  });

  it("keeps bypass arguments separate from observed project settings", () => {
    const diagnostic = diagnoseRuntimePosture({
      runtime: "claude-code",
      cwd,
      applied: observeClaudePermission("--dangerously-skip-permissions"),
      fs: fsFixture({ [settingsPath]: JSON.stringify({ permissions: { defaultMode: "manual", deny: ["Read(/**)"] } }) }),
    });
    expect(diagnostic.enforcement).toMatchObject({
      axis: "permission",
      state: "unknown",
      expected: "bypassPermissions",
      effective: null,
      sourcePath: null,
      reason: "native_permission_effect_unverified",
    });
  });

  it("keeps the manual file default separate from launch-mode precedence", () => {
    const diagnostic = diagnoseRuntimePosture({
      runtime: "claude-code",
      cwd,
      applied: observeClaudePermission("--permission-mode acceptEdits"),
      fs: fsFixture({ [settingsPath]: JSON.stringify({ permissions: { defaultMode: "manual" } }) }),
    });
    expect(diagnostic.configuration).toMatchObject({ comparison: "aligned", expected: "acceptEdits" });
    expect(diagnostic.enforcement.state).toBe("unknown");
  });

  it("reports UNKNOWN-EFFECTIVE when live harness semantics cannot be resolved", () => {
    const diagnostic = diagnoseRuntimePosture({
      runtime: "claude-code",
      cwd,
      applied: observeClaudePermission("--permission-mode acceptEdits"),
      fs: {
        ...fsFixture({ [settingsPath]: JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }) }),
        claudePermissionModes: () => null,
      },
    });
    expect(diagnostic.configuration).toMatchObject({ comparison: "unknown", reason: "harness_semantics_unknown" });
  });

  it.each([
    ["missing", {}, "settings_missing"],
    ["malformed", { [settingsPath]: "{" }, "settings_unparseable"],
    ["top-level array", { [settingsPath]: "[]" }, "settings_invalid_shape"],
    ["scalar permissions", { [settingsPath]: JSON.stringify({ permissions: "denyAll" }) }, "permissions_invalid_shape"],
    ["conflicting rule", { [settingsPath]: JSON.stringify({ permissions: { defaultMode: "acceptEdits", allow: ["Read(/**)"], deny: ["Read(/**)"] } }) }, "conflicting_rules"],
  ])("keeps %s UNKNOWN-EFFECTIVE", (_name, files, reason) => {
    const diagnostic = diagnoseRuntimePosture({
      runtime: "claude-code",
      cwd,
      applied: observeClaudePermission("--permission-mode acceptEdits"),
      fs: fsFixture(files as Record<string, string>),
    });
    expect(diagnostic.configuration).toMatchObject({ comparison: "unknown", reason, sourcePath: settingsPath });
  });

  it.each([
    ["cwd/read", false, true, "denied", "available"],
    ["command/PATH", true, false, "visible", "missing"],
  ] as const)("isolates the %s axis while every other local axis stays healthy", (_axis, cwdVisible, commandPresent, cwdState, commandState) => {
    const diagnostic = diagnoseRuntimePosture({
      runtime: "claude-code",
      cwd,
      applied: observeClaudePermission("--permission-mode acceptEdits"),
      fs: {
        ...fsFixture({ [settingsPath]: JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }) }, cwdVisible),
        commandAvailable: () => commandPresent,
      },
    });
    expect(diagnostic.transport.state).toBe("healthy");
    expect(diagnostic.cwdRead.state).toBe(cwdState);
    expect(diagnostic.commandPath.state).toBe(commandState);
    expect(diagnostic.enforcement.state).toBe("unknown");
    expect(diagnostic.configuration?.comparison).toBe("aligned");
  });

  it("keeps unreadable settings separate from healthy transport, cwd, and command axes", () => {
    const denied = Object.assign(new Error("EACCES"), { code: "EACCES" });
    const diagnostic = diagnoseRuntimePosture({
      runtime: "claude-code",
      cwd,
      applied: observeClaudePermission("--permission-mode acceptEdits"),
      fs: {
        ...fsFixture({ [settingsPath]: denied }, true),
        commandAvailable: () => true,
      },
    });
    expect(diagnostic.transport.state).toBe("healthy");
    expect(diagnostic.cwdRead.state).toBe("visible");
    expect(diagnostic.commandPath.state).toBe("available");
    expect(diagnostic.configuration).toMatchObject({ comparison: "unknown", reason: "settings_unreadable" });
  });

  it("does not render Pi resource trust in a permissions column", () => {
    const diagnostic = diagnoseRuntimePosture({
      runtime: "pi",
      cwd,
      applied: observePiResourceTrust("no-approve"),
      fs: fsFixture({}),
    });
    const text = renderPermissionDriftSummary(diagnostic);
    expect(text).toContain("resource trust");
    expect(text).not.toMatch(/permission(?:s)?\s*:/i);
  });
});
