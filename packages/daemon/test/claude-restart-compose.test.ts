// #3766 — composing a Claude seat's in-place restart: the running launch is kept, and only the hook bridge's hooks are
// set or cleared to what OpenRig selects now. OpenRig's status line is the launch telemetry step's (after #3916), so a
// status line in the running settings is left as it runs here.
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { composeClaudeRestartArguments, isHookBridgeHook, type OwnedSettingSelection } from "../src/domain/claude-restart-compose.js";
import { continuationArguments } from "../src/domain/claude-continuation-launch.js";
import { managedClaudeNodeCommand } from "../src/domain/claude-activity-hooks.js";

const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-restart-compose-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const script = nodePath.join(dir, "claude-hook-bridge.cjs");
fs.writeFileSync(script, "");

const node = process.execPath;
const quoted = (mode: string) => managedClaudeNodeCommand(node, script, mode);
const waiter = { type: "command", command: quoted("waiter"), asyncRewake: true, timeout: 7200 };
const turn = { type: "command", command: quoted("turn"), timeout: 5 };
const bridgeHooks = { SessionStart: [{ hooks: [waiter] }], Stop: [{ hooks: [waiter] }], StopFailure: [{ hooks: [waiter] }], UserPromptSubmit: [{ hooks: [turn] }] };
const throttled = { type: "command", command: `f=/state/ctx/seat; p=$(cat); printf '%s' "$p" | node /seat/.openrig/context-collector.cjs /state/ctx /state/usage` };
const custom = { SessionStart: [{ hooks: [{ type: "command", command: "my-own-hook" }] }] };

const off: OwnedSettingSelection = { hookBridge: { on: false } };
const bridgeOnly: OwnedSettingSelection = { hookBridge: { on: true } };
const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf("--settings") + 1]!) as Record<string, any>;
const outcome = (composed: ReturnType<typeof composeClaudeRestartArguments>, name: string) => composed.settings.find((s) => s.name === name)!;

describe("composing a Claude restart", () => {
  it("keeps every running option, in its order and with its exact bytes, when nothing OpenRig owns changes", () => {
    const captured = ["--permission-mode", "auto", "--settings", JSON.stringify({ permissions: { allow: ["Read"] }, hooks: custom, statusLine: throttled }), "--model", "opus", "--effort", "high", "--add-dir", "/a b", "--name", "dev-impl@rig"];
    const composed = composeClaudeRestartArguments(captured, off, undefined, script);
    expect(composed.args).toEqual(captured);
    expect(composed.settings.map((s) => s.result)).toEqual(["kept"]);
  });

  it("the regression: captured arguments without the bridge don't discard a newly selected bridge", () => {
    const captured = ["--settings", JSON.stringify({ permissions: { allow: ["Read"] } }), "--model", "opus"];
    const composed = composeClaudeRestartArguments(captured, bridgeOnly, undefined, script);
    expect(settingsOf(composed.args)).toEqual({ permissions: { allow: ["Read"] }, hooks: bridgeHooks });
    expect(composed.args.slice(2)).toEqual(["--model", "opus"]);
    expect(outcome(composed, "hook_bridge")).toMatchObject({ running: "off", selected: "on", composed: "on", result: "set" });
  });

  it("sets the bridge into a launch that had no --settings at all", () => {
    const composed = composeClaudeRestartArguments(["--model", "opus"], bridgeOnly, undefined, script);
    expect(composed.args.slice(0, 2)).toEqual(["--model", "opus"]);
    expect(settingsOf(composed.args)).toEqual({ hooks: bridgeHooks });
    expect(composed.settings.map((s) => s.result)).toEqual(["set"]);
  });

  // #4275: an API error ends Claude's turn with StopFailure, where a launch puts the same waiter as at Stop. A seat
  // restarted in place keeps that boundary.
  it("a restarted seat keeps the bridge's StopFailure waiter: kept as it runs, and added to a bridge launched without it", () => {
    const running = composeClaudeRestartArguments(["--settings", JSON.stringify({ hooks: bridgeHooks })], bridgeOnly, undefined, script);
    expect(settingsOf(running.args).hooks.StopFailure).toEqual([{ hooks: [waiter] }]);
    expect(outcome(running, "hook_bridge")).toMatchObject({ running: "on", composed: "on", result: "kept" });
    const { StopFailure: _none, ...before4275 } = bridgeHooks;
    const added = composeClaudeRestartArguments(["--settings", JSON.stringify({ hooks: before4275 })], bridgeOnly, undefined, script);
    expect(settingsOf(added.args).hooks.StopFailure).toEqual(settingsOf(added.args).hooks.Stop);
    expect(outcome(added, "hook_bridge")).toMatchObject({ running: "on", composed: "on", result: "set" });
  });

  it("clears the bridge OpenRig no longer selects, keeping custom hooks, the status line and other keys in place", () => {
    const running = { permissions: { allow: ["Read"] }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: "my-own-hook" }, waiter] }], Stop: [{ hooks: [waiter] }], UserPromptSubmit: [{ hooks: [turn] }] }, statusLine: throttled, idleCompaction: false };
    const composed = composeClaudeRestartArguments(["--settings", JSON.stringify(running)], { hookBridge: { on: false, why: "the seat's hook bridge is off" } }, undefined, script);
    expect(settingsOf(composed.args)).toEqual({ permissions: { allow: ["Read"] }, hooks: custom, statusLine: throttled, idleCompaction: false });
    expect(outcome(composed, "hook_bridge")).toMatchObject({ running: "on", composed: "off", result: "cleared" });
    expect(outcome(composed, "hook_bridge").detail).toContain("the seat's hook bridge is off");
  });

  it("an unsupported bridge version clears the bridge, with why, and isn't a refusal", () => {
    const composed = composeClaudeRestartArguments(["--settings", JSON.stringify({ hooks: bridgeHooks })],
      { hookBridge: { on: false, why: "the target Claude 2.1.200 is older than the bridge's 2.1.287; delivery stays typed" } }, undefined, script);
    expect(composed.args).toEqual(["--settings", "{}"]);
    expect(outcome(composed, "hook_bridge").detail).toContain("delivery stays typed");
  });

  it("a bridge already running is replaced with this daemon's hook commands", () => {
    const old = { type: "command", command: `/old/node /old/assets/claude-hook-bridge.cjs waiter`, asyncRewake: true, timeout: 7200 };
    const composed = composeClaudeRestartArguments(["--settings", JSON.stringify({ hooks: { SessionStart: [{ hooks: [old] }], Stop: [{ hooks: [old] }] } })], bridgeOnly, undefined, script);
    expect(settingsOf(composed.args)).toEqual({ hooks: bridgeHooks });
    expect(outcome(composed, "hook_bridge")).toMatchObject({ running: "on", composed: "on", result: "set" });
  });

  it("an opaque settings file is sent as it is, and the bridge is named not applied, never kept", () => {
    const captured = ["--settings", "/home/me/my rules.json", "--model", "opus"];
    const composed = composeClaudeRestartArguments(captured, bridgeOnly, undefined, script);
    expect(composed.args).toEqual(captured);
    expect(composed.settings.map((s) => [s.running, s.composed, s.result])).toEqual([["unknown", "unknown", "not_applied"]]);
  });

  // After #3916 every launch composes OpenRig's status line in its telemetry step, which the restart's command runs; the
  // composer leaves a running status line, OpenRig's or the person's, as it is.
  it("leaves a status line as it runs, OpenRig's collector or the person's own, for the launch's own step", () => {
    for (const line of [throttled, { type: "command", command: "node /old/install/.openrig/context-collector.cjs /state/ctx /state/usage" }, { type: "command", command: "my-status" }]) {
      const captured = ["--settings", JSON.stringify({ permissions: { allow: ["Read"] }, statusLine: line })];
      const composed = composeClaudeRestartArguments(captured, off, undefined, script);
      expect(composed.args).toEqual(captured);
      expect(composed.settings.map((s) => s.name)).toEqual(["hook_bridge"]);
    }
  });

  it("an inline --settings= value keeps its form, and earlier values only lose OpenRig's entries", () => {
    const captured = [`--settings=${JSON.stringify({ hooks: bridgeHooks, model: "x" })}`, "--settings", JSON.stringify({ permissions: {} })];
    const composed = composeClaudeRestartArguments(captured, bridgeOnly, undefined, script);
    expect(composed.args[0]).toBe(`--settings=${JSON.stringify({ model: "x" })}`);
    expect(JSON.parse(composed.args[2]!)).toEqual({ permissions: {}, hooks: bridgeHooks });
  });

  it("the bridge selected without its script installed is named not applied", () => {
    const composed = composeClaudeRestartArguments([], bridgeOnly, undefined, nodePath.join(dir, "missing", "claude-hook-bridge.cjs"));
    expect(composed.args).toEqual([]);
    expect(outcome(composed, "hook_bridge")).toMatchObject({ result: "not_applied", composed: "off" });
  });

  it("unknown options and a positional prompt are named as not carried, by name only", () => {
    const help = "  --settings <file-or-json>  Settings\n  --model <model>  Model\n  -r, --resume [id]  Resume";
    const mapped = continuationArguments(["claude", "--model", "opus", "--future=private-value", "--resume", "old", "do the work"], help);
    expect(mapped.args).toEqual(["--model", "opus"]);
    expect(mapped.dropped).toEqual(["--future", "positional startup input"]);
    expect(JSON.stringify(mapped)).not.toContain("private-value");
  });

  it("matches OpenRig's own entries by their words, never a substring", () => {
    expect(isHookBridgeHook(waiter)).toBe(true);
    expect(isHookBridgeHook({ type: "command", command: `${node} ${script} waiter --extra` })).toBe(false);
    expect(isHookBridgeHook({ type: "command", command: `echo claude-hook-bridge.cjs waiter` })).toBe(false);
  });
});
