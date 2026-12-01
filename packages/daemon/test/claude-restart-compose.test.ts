// #3766 — composing a Claude seat's in-place restart: the running launch is kept, and only OpenRig's own settings
// entries (the hook bridge's hooks, the throttled status line) are set or cleared to what OpenRig selects now.
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { composeClaudeRestartArguments, isHookBridgeHook, isThrottledStatusLineCommand, type OwnedSettingSelection } from "../src/domain/claude-restart-compose.js";
import { continuationArguments } from "../src/domain/claude-continuation-launch.js";
import { shellQuote } from "../src/adapters/shell-quote.js";

const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-restart-compose-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const script = nodePath.join(dir, "claude-hook-bridge.cjs");
fs.writeFileSync(script, "");

const node = process.execPath;
const quoted = (mode: string) => [node, script, mode].map(shellQuote).join(" ");
const waiter = { type: "command", command: quoted("waiter"), asyncRewake: true, timeout: 7200 };
const turn = { type: "command", command: quoted("turn"), timeout: 5 };
const bridgeHooks = { SessionStart: [{ hooks: [waiter] }], Stop: [{ hooks: [waiter] }], UserPromptSubmit: [{ hooks: [turn] }] };
const throttled = { type: "command", command: `f=/state/ctx/seat; p=$(cat); printf '%s' "$p" | node /seat/.openrig/context-collector.cjs /state/ctx /state/usage` };
const custom = { SessionStart: [{ hooks: [{ type: "command", command: "my-own-hook" }] }] };

const off: OwnedSettingSelection = { hookBridge: { on: false }, statusLine: { value: null } };
const bridgeOnly: OwnedSettingSelection = { hookBridge: { on: true }, statusLine: { value: null } };
const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf("--settings") + 1]!) as Record<string, any>;
const outcome = (composed: ReturnType<typeof composeClaudeRestartArguments>, name: string) => composed.settings.find((s) => s.name === name)!;

describe("composing a Claude restart", () => {
  it("keeps every running option, in its order and with its exact bytes, when nothing OpenRig owns changes", () => {
    const captured = ["--permission-mode", "auto", "--settings", JSON.stringify({ permissions: { allow: ["Read"] }, hooks: custom }), "--model", "opus", "--effort", "high", "--add-dir", "/a b", "--name", "dev-impl@rig"];
    const composed = composeClaudeRestartArguments(captured, off, undefined, script);
    expect(composed.args).toEqual(captured);
    expect(composed.settings.map((s) => s.result)).toEqual(["kept", "kept"]);
  });

  it("the regression: captured arguments without the bridge don't discard a newly selected bridge", () => {
    const captured = ["--settings", JSON.stringify({ permissions: { allow: ["Read"] } }), "--model", "opus"];
    const composed = composeClaudeRestartArguments(captured, bridgeOnly, undefined, script);
    expect(settingsOf(composed.args)).toEqual({ permissions: { allow: ["Read"] }, hooks: bridgeHooks });
    expect(composed.args.slice(2)).toEqual(["--model", "opus"]);
    expect(outcome(composed, "hook_bridge")).toMatchObject({ running: "off", selected: "on", composed: "on", result: "set" });
  });

  it("sets both owned settings into a launch that had no --settings at all", () => {
    const composed = composeClaudeRestartArguments(["--model", "opus"], { hookBridge: { on: true }, statusLine: { value: throttled } }, undefined, script);
    expect(composed.args.slice(0, 2)).toEqual(["--model", "opus"]);
    expect(settingsOf(composed.args)).toEqual({ hooks: bridgeHooks, statusLine: throttled });
    expect(composed.settings.map((s) => s.result)).toEqual(["set", "set"]);
  });

  it("clears the bridge and status line OpenRig no longer selects, keeping custom hooks and other keys in place", () => {
    const running = { permissions: { allow: ["Read"] }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: "my-own-hook" }, waiter] }], Stop: [{ hooks: [waiter] }], UserPromptSubmit: [{ hooks: [turn] }] }, statusLine: throttled, idleCompaction: false };
    const composed = composeClaudeRestartArguments(["--settings", JSON.stringify(running)], { hookBridge: { on: false, why: "the seat's hook bridge is off" }, statusLine: { value: null } }, undefined, script);
    expect(settingsOf(composed.args)).toEqual({ permissions: { allow: ["Read"] }, hooks: custom, idleCompaction: false });
    expect(outcome(composed, "hook_bridge")).toMatchObject({ running: "on", composed: "off", result: "cleared" });
    expect(outcome(composed, "hook_bridge").detail).toContain("the seat's hook bridge is off");
    expect(outcome(composed, "status_line")).toMatchObject({ running: "on", composed: "off", result: "cleared" });
  });

  it("an unsupported bridge version clears the bridge, with why, and isn't a refusal", () => {
    const composed = composeClaudeRestartArguments(["--settings", JSON.stringify({ hooks: bridgeHooks })],
      { hookBridge: { on: false, why: "the target Claude 2.1.200 is older than the bridge's 2.1.287; delivery stays typed" }, statusLine: { value: null } }, undefined, script);
    expect(composed.args).toEqual(["--settings", "{}"]);
    expect(outcome(composed, "hook_bridge").detail).toContain("delivery stays typed");
  });

  it("a bridge already running is replaced with this daemon's hook commands", () => {
    const old = { type: "command", command: `/old/node /old/assets/claude-hook-bridge.cjs waiter`, asyncRewake: true, timeout: 7200 };
    const composed = composeClaudeRestartArguments(["--settings", JSON.stringify({ hooks: { SessionStart: [{ hooks: [old] }], Stop: [{ hooks: [old] }] } })], bridgeOnly, undefined, script);
    expect(settingsOf(composed.args)).toEqual({ hooks: bridgeHooks });
    expect(outcome(composed, "hook_bridge")).toMatchObject({ running: "on", composed: "on", result: "set" });
  });

  it("an opaque settings file is sent as it is, and each selection is named not applied, never kept", () => {
    const captured = ["--settings", "/home/me/my rules.json", "--model", "opus"];
    const composed = composeClaudeRestartArguments(captured, { hookBridge: { on: true }, statusLine: { value: throttled } }, undefined, script);
    expect(composed.args).toEqual(captured);
    expect(composed.settings.map((s) => [s.running, s.composed, s.result])).toEqual([["unknown", "unknown", "not_applied"], ["unknown", "unknown", "not_applied"]]);
  });

  it("a custom status line in the running settings wins over the throttle, which is named not applied", () => {
    const mine = { type: "command", command: "my-status" };
    const composed = composeClaudeRestartArguments(["--settings", JSON.stringify({ statusLine: mine })], { hookBridge: { on: false }, statusLine: { value: throttled } }, undefined, script);
    expect(settingsOf(composed.args)).toEqual({ statusLine: mine });
    expect(outcome(composed, "status_line")).toMatchObject({ result: "not_applied", composed: "on" });
  });

  // The maintainer's item 7: a plain collector an earlier launch sent, from any install's path, is OpenRig's, not the person's.
  it("a plain OpenRig collector as the status line is OpenRig's: replaced with the one selected now, or cleared", () => {
    const plain = { type: "command", command: "node /old/install/.openrig/context-collector.cjs /state/ctx /state/usage" };
    const captured = ["--settings", JSON.stringify({ permissions: { allow: ["Read"] }, statusLine: plain })];
    const on = composeClaudeRestartArguments(captured, { hookBridge: { on: false }, statusLine: { value: throttled } }, undefined, script);
    expect(settingsOf(on.args)).toEqual({ permissions: { allow: ["Read"] }, statusLine: throttled });
    expect(outcome(on, "status_line")).toMatchObject({ running: "on", composed: "on", result: "set" });
    const cleared = composeClaudeRestartArguments(captured, off, undefined, script);
    expect(settingsOf(cleared.args)).toEqual({ permissions: { allow: ["Read"] } });
    expect(outcome(cleared, "status_line")).toMatchObject({ composed: "off", result: "cleared" });
  });

  it("an inline --settings= value keeps its form, and earlier values only lose OpenRig's entries", () => {
    const captured = [`--settings=${JSON.stringify({ hooks: bridgeHooks, model: "x" })}`, "--settings", JSON.stringify({ permissions: {} })];
    const composed = composeClaudeRestartArguments(captured, { hookBridge: { on: true }, statusLine: { value: null } }, undefined, script);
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
    expect(isThrottledStatusLineCommand(throttled.command)).toBe(true);
    expect(isThrottledStatusLineCommand(`f=x; printf '%s' "$p" | my-collector`)).toBe(false);
    expect(isThrottledStatusLineCommand("node /seat/.openrig/context-collector.cjs /a /b")).toBe(false);
  });
});
