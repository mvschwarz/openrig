import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { composeClaudeLaunchSettings, transportClaudeSettings, ownClaudeSettings } from "../src/adapters/claude-settings-transport.js";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import { resumedClaudeArguments, sentClaudeAutoMode, continuationChoiceNotes } from "../src/domain/claude-continuation-launch.js";

const roots: string[] = [];
const seat = () => {
  const openrigHome = fs.mkdtempSync(path.join(os.tmpdir(), "claude-settings-"));
  roots.push(openrigHome);
  return { openrigHome, session: "builder@fixture" };
};
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe("Claude settings file transport", () => {
  it.each([0, 1])("A16.2 sends the final settings at the 2 MiB boundary plus %s byte", extra => {
    const context = seat(), warnings: string[] = [], limit = 2_097_152;
    const hooks = { Stop: [{ hooks: [{ type: "command", command: "echo kept" }] }] };
    const statusLine = { type: "command", command: "echo status" };
    const composed = (name: string) => ({ permissions: { deny: ["Agent"] },
      deniedMcpServers: [{ serverName: name }], hooks, statusLine });
    const emptyBytes = Buffer.byteLength(JSON.stringify(composed("")), "utf8");
    const width = limit - emptyBytes;
    const name = "é".repeat(Math.floor(width / 2)) + "x".repeat(width % 2 + extra);
    expect(Buffer.byteLength(JSON.stringify(composed(name)), "utf8")).toBe(limit + extra);
    const original = { permissions: { deny: ["Agent"] }, deniedMcpServers: [{ serverName: name }] };
    const args = composeClaudeLaunchSettings(["--settings", JSON.stringify(original)], context, context.openrigHome,
      warnings, (settings, requirePrivateFile) => { requirePrivateFile(); return { ...settings, hooks, statusLine }; }, undefined, undefined,
      { saved: [name] });
    expect(args[1]!.length).toBeLessThan(256);
    const sent = JSON.parse(fs.readFileSync(args[1]!, "utf8")) as Record<string, unknown>;
    const retained = JSON.parse(ownClaudeSettings(args[1]!, context)!) as Record<string, unknown>;
    expect(sent).toMatchObject({ permissions: original.permissions, hooks, statusLine });
    expect(sent.deniedMcpServers).toEqual(extra ? undefined : original.deniedMcpServers);
    expect(retained.deniedMcpServers).toEqual(sent.deniedMcpServers);
    expect(warnings).toHaveLength(extra);
    if (extra) expect(warnings[0]).toContain("2097153");
    if (extra) expect(warnings[0]).toContain("sent no denied MCP server list instead");
  });

  it.each([
    ["OpenRig's own earlier list", [{ serverName: "earlier" }], false],
    ["a handwritten list with another field", [{ serverName: "by-hand", note: "keep me" }], true],
    ["a handwritten entry without a server name", [{ serverUrl: "https://example.invalid/*" }], true],
  ])("A16.3 sends %s unchanged in place of a saved list that does not fit", (_name, value, handwritten) => {
    const context = seat(), warnings: string[] = [], name = "x".repeat(2_097_152);
    const args = composeClaudeLaunchSettings(["--settings", JSON.stringify({ deniedMcpServers: [{ serverName: name }] })], context,
      context.openrigHome, warnings, settings => ({ ...settings, fastMode: true }), undefined, undefined,
      { saved: [name], previous: { value, handwritten } });
    expect(JSON.parse(args[1]!)).toEqual({ deniedMcpServers: value, fastMode: true });
    expect(warnings).toEqual([expect.stringContaining(`sent ${handwritten ? "the handwritten captured list" : "the earlier OpenRig list"} instead`)]);
  });

  const LIMIT = 2_097_152;
  // A person's own file whose list, once OpenRig's addition is composed into it, comes to `bytes`.
  const ownFile = (context: ReturnType<typeof seat>, bytes: number, listed?: string) => {
    const composed = (name: string) => ({ deniedMcpServers: [{ serverName: name }], extra: "y".repeat(200) });
    const name = listed ?? "x".repeat(bytes - Buffer.byteLength(JSON.stringify(composed(""))));
    const source = path.join(context.openrigHome, "mine.json");
    fs.writeFileSync(source, JSON.stringify({ deniedMcpServers: [{ serverName: name }] }));
    return { name, source, before: fs.readFileSync(source, "utf8") };
  };
  const add = (length: number) => (settings: Record<string, unknown>) => ({ ...settings, extra: "y".repeat(length) });

  it.each([
    ["A19.1 the same list as the saved one", false],
    ["A19.3 another list than the saved one", true],
  ])("sends the person's own settings file as it is when the settings are too large: %s", (_name, other) => {
    const context = seat(), warnings: string[] = [], onNotApplied = vi.fn();
    const { name, source, before } = ownFile(context, LIMIT + 1);
    const args = composeClaudeLaunchSettings(["--settings", source], context, context.openrigHome, warnings, add(200), undefined, undefined,
      { saved: other ? ["github"] : [name], onNotApplied });
    expect(args).toEqual(["--settings", source]);
    expect(warnings).toEqual([expect.stringContaining("kept the original --settings file")]);
    expect(onNotApplied).not.toHaveBeenCalled();
    expect(fs.readFileSync(source, "utf8")).toBe(before);
  });

  it("A19.2 stages the person's list with OpenRig's additions when the settings are exactly at the limit", () => {
    const context = seat(), warnings: string[] = [], { name, source, before } = ownFile(context, LIMIT);
    const args = composeClaudeLaunchSettings(["--settings", source], context, context.openrigHome, warnings, add(200), undefined, undefined,
      { saved: [name] });
    expect(fs.statSync(args[1]!).size).toBe(LIMIT);
    expect(JSON.parse(fs.readFileSync(args[1]!, "utf8"))).toEqual({ deniedMcpServers: [{ serverName: name }], extra: "y".repeat(200) });
    expect(warnings).toEqual([]);
    expect(fs.readFileSync(source, "utf8")).toBe(before);
  });

  it("A19.4 goes back to the person's own file when a private stage of it has grown over the limit", () => {
    const context = seat(), warnings: string[] = [], onNotApplied = vi.fn(), { name, source } = ownFile(context, LIMIT);
    const first = composeClaudeLaunchSettings(["--settings", source], context, context.openrigHome, [], add(200), undefined, undefined,
      { saved: [name] });
    expect(first[1]).not.toBe(source);
    const next = composeClaudeLaunchSettings(first, context, context.openrigHome, warnings, add(201), undefined, undefined,
      { saved: [name], onNotApplied });
    expect(next).toEqual(["--settings", source]);
    expect(warnings).toEqual([expect.stringContaining("kept the original --settings file")]);
    expect(onNotApplied).not.toHaveBeenCalled();
  });

  // A private stage from an OpenRig that didn't record the source: named by its contents alone.
  const olderStage = (context: ReturnType<typeof seat>, value: string) => {
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const directory = path.join(context.openrigHome, "state", "claude-settings", hash(context.session));
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, `private-${hash(value)}.json`);
    fs.writeFileSync(file, value);
    return file;
  };

  it("A19.5 records no source for an older private stage whose list is left out", () => {
    const context = seat(), name = "x".repeat(LIMIT - 100);
    const file = olderStage(context, JSON.stringify({ deniedMcpServers: [{ serverName: name }] }));
    const args = composeClaudeLaunchSettings(["--settings", file], context, context.openrigHome, [], add(200), undefined, undefined,
      { saved: [name] });
    expect(JSON.parse(fs.readFileSync(args[1]!, "utf8"))).toEqual({ extra: "y".repeat(200) });
    expect(fs.existsSync(`${args[1]}.source`)).toBe(false);
  });

  it("A19.5 keeps an older private stage as the arguments when nothing else can be staged", () => {
    const context = seat(), name = "x".repeat(LIMIT - 100);
    const file = olderStage(context, JSON.stringify({ deniedMcpServers: [{ serverName: name }] }));
    expect(composeClaudeLaunchSettings(["--settings", file], context, context.openrigHome, [], add(LIMIT), undefined, undefined,
      { saved: [name] })).toEqual(["--settings", file]);
  });

  it("A16.3 keeps OpenRig's earlier list when the settings with it are exactly 2 MiB", () => {
    const context = seat(), name = "x".repeat(2_097_152);
    const earlier = [{ serverName: "y".repeat(2_097_152 - Buffer.byteLength(JSON.stringify({ deniedMcpServers: [{ serverName: "" }] }))) }];
    const args = composeClaudeLaunchSettings(["--settings", JSON.stringify({ deniedMcpServers: [{ serverName: name }] })], context,
      context.openrigHome, [], (settings, requirePrivateFile) => { requirePrivateFile(); return settings; }, undefined, undefined,
      { saved: [name], previous: { value: earlier, handwritten: false } });
    expect(JSON.parse(args[1]!)).toEqual({ deniedMcpServers: earlier });
  });

  it("A16.3 leaves a list that isn't the saved one alone when the settings are too large", () => {
    const context = seat(), warnings: string[] = [], deniedMcpServers = [{ serverName: "by-hand" }];
    const args = composeClaudeLaunchSettings(["--settings", JSON.stringify({ deniedMcpServers })], context, context.openrigHome, warnings,
      settings => ({ ...settings, big: "x".repeat(2_097_152) }), undefined, undefined, { saved: ["github"] });
    expect(JSON.parse(args[1]!)).toMatchObject({ deniedMcpServers });
    expect(warnings).toEqual([]);
  });

  it("A16.4 a private staged file keeps an inline original that holds the list sent, for the next relaunch", () => {
    const context = seat(), name = "x".repeat(2_097_152 - 100);
    const first = composeClaudeLaunchSettings(["--settings", JSON.stringify({ deniedMcpServers: [{ serverName: name }] })], context,
      context.openrigHome, [], (settings, requirePrivateFile) => { requirePrivateFile(); return { ...settings, a: 1 }; }, undefined, undefined,
      { saved: [name] });
    const next = composeClaudeLaunchSettings(first, context, context.openrigHome, [],
      settings => ({ ...settings, extra: "y".repeat(200) }), undefined, undefined, { saved: [name] });
    const retained = JSON.parse(ownClaudeSettings(next[1]!, context)!) as Record<string, unknown>;
    expect(retained).not.toHaveProperty("deniedMcpServers");
  });

  it("A16.3b sends no list when the captured one doesn't fit either", () => {
    const context = seat(), warnings: string[] = [], name = "x".repeat(2_097_152);
    const args = composeClaudeLaunchSettings(["--settings", JSON.stringify({ deniedMcpServers: [{ serverName: name }] })], context,
      context.openrigHome, warnings, settings => settings, undefined, undefined,
      { saved: [name], previous: { value: [{ serverName: name }], handwritten: false } });
    expect(JSON.parse(args[1]!)).toEqual({});
    expect(warnings).toEqual([expect.stringContaining("no denied MCP server list")]);
  });

  it.each([false, true])("A16.7 does what it does with no list saved when the other settings alone are over the limit (private: %s)", isPrivate => {
    const name = "github", other = { env: { BIG: "x".repeat(2_097_152) } };
    const run = (denied: boolean) => {
      const context = seat(), warnings: string[] = [];
      const value = { keep: true, ...(denied ? { deniedMcpServers: [{ serverName: name }] } : {}) };
      const args = composeClaudeLaunchSettings(["--settings", JSON.stringify(value)], context, context.openrigHome, warnings,
        (settings, requirePrivateFile) => { if (isPrivate) requirePrivateFile(); return { ...settings, ...other }; },
        undefined, undefined, denied ? { saved: [name] } : undefined);
      return { args, warnings };
    };
    const without = run(false), withList = run(true);
    expect(withList.args).toEqual(without.args);
    expect(withList.warnings).toEqual([expect.stringContaining("was not applied"), ...without.warnings]);
  });

  it.each([false, true])("keeps file-backed settings private while adding launch settings (equals form %s)", inline => {
    const context = seat(), warnings: string[] = [];
    const source = path.join(context.openrigHome, "operator.json");
    const original = '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo user"}]}]},"other":"operator fixture"}\n';
    fs.writeFileSync(source, original);
    const argv = inline ? ["--settings=operator.json", "--model", "test"] : ["--settings", "operator.json", "--model", "test"];
    const args = composeClaudeLaunchSettings(argv, context, context.openrigHome, warnings, settings => ({
      ...settings, statusLine: { type: "command", command: "echo launcher" },
    }));
    const file = inline ? args[0]!.slice(11) : args[1]!;
    expect(args).toEqual(inline ? [`--settings=${file}`, "--model", "test"] : ["--settings", file, "--model", "test"]);
    expect(file).not.toBe(source);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ ...JSON.parse(original), statusLine: { type: "command", command: "echo launcher" } });
    expect(args.join(" ")).not.toContain("operator fixture");
    expect(fs.readFileSync(source, "utf8")).toBe(original);
    expect(warnings).toEqual([]);
    const continued = resumedClaudeArguments({ args, warnings }, [], "same", undefined, undefined, { environment: ["new"] }, context);
    expect(continued).toContain(inline ? `--settings=${file}` : file);
    expect(continued.join(" ")).not.toContain("operator fixture");
  });

  it("composes a user settings symlink into a private file and leaves the source intact", () => {
    const context = seat(), warnings: string[] = [];
    const source = path.join(context.openrigHome, "dotfiles.json");
    const link = path.join(context.openrigHome, "operator.json");
    const original = '{"env":{"EDITOR":"fixture"}}\n';
    fs.writeFileSync(source, original);
    fs.symlinkSync(source, link);
    const statusLine = { type: "command", command: "echo launcher" };

    const [, composed] = composeClaudeLaunchSettings(["--settings", "operator.json"], context, context.openrigHome,
      warnings, settings => ({ ...settings, statusLine }));

    expect(warnings).toEqual([]);
    expect(fs.statSync(composed!).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(composed!, "utf8"))).toEqual({ env: { EDITOR: "fixture" }, statusLine });
    expect(fs.readlinkSync(link)).toBe(source);
    expect(fs.readFileSync(source, "utf8")).toBe(original);
  });

  it("rereads each original settings path when resuming identical file-backed launches", () => {
    const context = seat(), warnings: string[] = [];
    const compose = (args: string[]) => composeClaudeLaunchSettings(args, context, context.openrigHome, warnings,
      settings => ({ ...settings, statusLine: settings.statusLine ?? { type: "command", command: "echo launcher" } }));
    const source = path.join(context.openrigHome, "dotfiles.json");
    const link = path.join(context.openrigHome, "operator.json");
    fs.writeFileSync(source, '{}');
    fs.symlinkSync(source, link);
    const sameBytes = compose(["--settings", "dotfiles.json"]);
    const captured = compose(["--settings=operator.json"]);
    const replacement = path.join(context.openrigHome, "edited.json");
    const edited = '{"env":{"EDITOR":"private-marker"},"statusLine":{"type":"command","command":"echo custom"}}';
    fs.writeFileSync(replacement, edited);
    fs.unlinkSync(link);
    fs.symlinkSync(replacement, link);

    const replay = (args: string[]) => compose(resumedClaudeArguments({ args, warnings }, [], "same",
      undefined, undefined, null, context));
    const other = replay(sameBytes);
    const resumed = replay(captured);
    const file = resumed[0]!.slice("--settings=".length);
    expect(JSON.parse(fs.readFileSync(other[1]!, "utf8"))).toMatchObject({ statusLine: { command: "echo launcher" } });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(JSON.parse(edited));
    expect(resumed.join(" ")).not.toContain("private-marker");
    expect(fs.readFileSync(replacement, "utf8")).toBe(edited);
    expect(fs.readlinkSync(link)).toBe(replacement);
    expect(warnings).toEqual([]);
  });

  it("does not follow a link in the seat's staged settings directory", () => {
    const context = seat(), warnings: string[] = [];
    const source = path.join(context.openrigHome, "operator.json");
    fs.writeFileSync(source, "{}");
    const [, staged] = composeClaudeLaunchSettings(["--settings", source], context, context.openrigHome,
      warnings, settings => ({ ...settings, statusLine: { type: "command", command: "echo launcher" } }));
    fs.unlinkSync(staged!);
    fs.symlinkSync(source, staged!);
    const args = ["--settings", staged!];

    expect(composeClaudeLaunchSettings(args, context, context.openrigHome, warnings,
      settings => ({ ...settings, idleCompaction: false }))).toEqual(args);
    expect(warnings).toEqual([expect.stringContaining("kept the original --settings file")]);
  });

  it("preserves the original file argument when a private composed value cannot be staged", () => {
    const context = seat(), warnings: string[] = [];
    const source = path.join(context.openrigHome, "operator.json");
    fs.writeFileSync(source, '{"opaque":"fixture-only"}');
    fs.writeFileSync(path.join(context.openrigHome, "state"), "not a directory");
    const argv = ["--settings", source];
    const args = composeClaudeLaunchSettings(argv, context, context.openrigHome, warnings, settings => ({ ...settings, idleCompaction: false }));
    expect(args).toEqual(argv);
    expect(warnings).toEqual([expect.stringContaining("kept the original --settings file")]);
    expect(warnings.join(" ")).not.toContain("fixture-only");
  });

  it("keeps malformed settings for Claude to handle", () => {
    const context = seat(), warnings: string[] = [];
    const source = path.join(context.openrigHome, "operator.json");
    fs.writeFileSync(source, "[broken fixture");
    const argv = ["--settings", source];
    expect(composeClaudeLaunchSettings(argv, context, context.openrigHome, warnings, () => ({ idleCompaction: false }))).toEqual(argv);
    expect(warnings).toEqual([expect.stringContaining("kept the original --settings file")]);
  });

  it("keeps the exact 64 KiB margin inline and stages the next byte", () => {
    const context = seat(), value = JSON.stringify({ x: "x".repeat(65528) });
    expect(Buffer.byteLength(value)).toBe(65536);
    expect(transportClaudeSettings(["--settings", value], context, [])).toEqual(["--settings", value]);
    const larger = JSON.stringify({ x: "x".repeat(65529) });
    expect(fs.readFileSync(transportClaudeSettings(["--settings", larger], context, [])[1]!, "utf8")).toBe(larger);
  });

  it("keeps small composed permissions, hooks, status line and auto mode byte-identical", () => {
    const context = seat();
    const args = operationalLaunchArgs("claude-code", { teamPermissionDefault: true, managedCompaction: true,
      hookBridge: true, claudePermissions: { deny: ["Read(/example/private/**)"] },
      statusLine: { type: "command", command: "echo fixture" }, claudeAutoMode: { environment: ["$defaults", "fixture"] } });
    expect(transportClaudeSettings(args, context, [])).toEqual(args);
    expect(fs.readdirSync(context.openrigHome)).toEqual([]);
  });

  it("stages exact UTF-8 bytes above the margin in a reusable 0600 content-addressed file", () => {
    const context = seat(), warnings: string[] = [];
    const value = JSON.stringify({ text: "🙂".repeat(20000) });
    expect(value.length).toBeLessThan(65536);
    const args = ["--settings", value];
    const staged = transportClaudeSettings(args, context, warnings);
    const file = staged[1]!;
    expect(path.basename(file)).toBe(`${createHash("sha256").update(value).digest("hex")}.json`);
    expect(fs.readFileSync(file, "utf8")).toBe(value);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(transportClaudeSettings(args, context, warnings)).toEqual(staged);
    expect(warnings).toEqual([]);
    expect(ownClaudeSettings(file, { ...context, session: "someone-else@fixture" })).toBeUndefined();
  });

  it("keeps the current and captured live file, pruning only older generated files for this seat", () => {
    const context = seat();
    const args = (n: number) => ["--settings", JSON.stringify({ text: String(n).repeat(70000) })];
    const live = transportClaudeSettings(args(1), context, []);
    const edited = transportClaudeSettings(args(2), context, [], live)[1]!;
    fs.writeFileSync(edited, '{"changed":true}');
    const stale = transportClaudeSettings(args(3), context, [], live);
    const foreign = path.join(path.dirname(live[1]!), "operator.json");
    fs.writeFileSync(foreign, "untouched");
    const current = transportClaudeSettings(args(4), context, [], live);
    expect(fs.existsSync(live[1]!)).toBe(true);
    expect(fs.existsSync(current[1]!)).toBe(true);
    expect(fs.existsSync(stale[1]!)).toBe(false);
    expect(fs.readFileSync(edited, "utf8")).toBe('{"changed":true}');
    expect(fs.readFileSync(foreign, "utf8")).toBe("untouched");
  });

  it("publishes a complete file on retry after a partial write fails", () => {
    const context = seat(), warnings: string[] = [];
    const value = JSON.stringify({ text: "x".repeat(70000) });
    const args = ["--settings", value];
    const write = fs.writeFileSync;
    const failure = vi.spyOn(fs, "writeFileSync").mockImplementationOnce((file, _data, options) => {
      write(file, value.slice(0, 100), options);
      throw new Error("injected storage failure after a partial write");
    });
    try {
      expect(transportClaudeSettings(args, context, warnings)).toEqual(args);
      expect(warnings).toEqual([expect.stringContaining("injected storage failure")]);
    } finally {
      failure.mockRestore();
    }

    const retryWarnings: string[] = [];
    const [, published] = transportClaudeSettings(args, context, retryWarnings);
    expect(published).not.toBe(value);
    expect(ownClaudeSettings(published!, context)).toBe(value);
    expect(fs.readdirSync(path.dirname(published!))).toEqual([path.basename(published!)]);
    expect(retryWarnings).toEqual([]);
  });

  it("falls back inline with size and failed-write warnings, without including settings content", () => {
    const context = seat(), warnings: string[] = [];
    fs.writeFileSync(path.join(context.openrigHome, "state"), "not a directory");
    const args = ["--settings", JSON.stringify({ privateMarker: "sensitive-fixture-marker" + "x".repeat(70000) })];
    expect(transportClaudeSettings(args, context, warnings)).toEqual(args);
    expect(warnings.join(" ")).toMatch(/\d+ UTF-8 bytes.*file write failed.*inline/);
    expect(warnings.join(" ")).not.toContain("sensitive-fixture-marker");
  });

  it.each([false, true])("rewrites own captured settings for auto mode and stages the result (equals form %s)", inline => {
    const context = seat();
    const value = JSON.stringify({ custom: "x".repeat(70000), autoMode: { environment: ["old"] } });
    const live = transportClaudeSettings(inline ? [`--settings=${value}`] : ["--settings", value], context, []);
    const block = { environment: ["new"] };
    const composed = resumedClaudeArguments({ args: live, warnings: [] }, [], "same", undefined, undefined, block, context);
    const current = transportClaudeSettings(composed, context, [], live);
    expect(sentClaudeAutoMode(current, context)).toEqual(block);
    const file = inline ? current[0]!.slice(11) : current[1]!;
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ custom: "x".repeat(70000), autoMode: block });
    expect(ownClaudeSettings(inline ? live[0]!.slice(11) : live[1]!, context)).toBe(value);
  });

  it("reports no auto mode block when the last settings value has none", () => {
    const block = { environment: ["earlier"] };
    expect(sentClaudeAutoMode(["--settings", JSON.stringify({ autoMode: block }), "--settings", "{}"])).toBeNull();
    expect(sentClaudeAutoMode(["--settings", "{}", "--settings", JSON.stringify({ autoMode: block })])).toEqual(block);
  });

  it("reads the auto mode block of the last settings value, and is unknown only when that one is an unreadable file", () => {
    const block = { environment: ["last"] };
    const value = ["--settings", JSON.stringify({ autoMode: block })];
    const file = ["--settings", "/tmp/foreign-settings.json"];
    expect(sentClaudeAutoMode([...value, ...value])).toEqual(block);
    expect(sentClaudeAutoMode([...file, ...value])).toEqual(block);
    expect(sentClaudeAutoMode([...value, ...file])).toBeUndefined();
  });

  it("keeps foreign and modified files opaque rather than changing their auto mode", () => {
    const context = seat();
    const foreign = path.join(context.openrigHome, "operator.json");
    fs.writeFileSync(foreign, JSON.stringify({ autoMode: { environment: ["foreign"] } }));
    const args = ["--settings", foreign];
    expect(transportClaudeSettings(args, context, [])).toEqual(args);
    expect(sentClaudeAutoMode(args, context)).toBeUndefined();
    const owned = transportClaudeSettings(["--settings", JSON.stringify({ x: "x".repeat(70000) })], context, [])[1]!;
    fs.writeFileSync(owned, "{}");
    expect(ownClaudeSettings(owned, context)).toBeUndefined();
  });
});

it.each([false, true])("reconciles an automatic roster allowance in the seat's staged settings (inline flag=%s)", inline => {
  const context = seat();
  const roster = "Edit(//fixture/workspace/rosters/*.json)";
  const authored = "Read(//fixture/reference.md)";
  const original = JSON.stringify({ custom: "x".repeat(70000), permissions: { allow: [roster, authored], ask: ["Edit(//fixture/manual.json)"] } });
  const warnings: string[] = [];
  const captured = transportClaudeSettings(inline ? [`--settings=${original}`] : ["--settings", original], context, warnings);
  const oldFile = inline ? captured[0]!.slice(11) : captured[1]!;
  expect(path.isAbsolute(oldFile)).toBe(true);
  const resumed = resumedClaudeArguments({ args: captured, warnings }, [], "same", undefined, undefined, undefined, context,
    undefined, [], [roster]);
  const next = transportClaudeSettings(resumed, context, warnings, captured);
  const newFile = inline ? next[0]!.slice(11) : next[1]!;
  expect(JSON.parse(fs.readFileSync(newFile, "utf8"))).toEqual({ ...JSON.parse(original),
    permissions: { allow: [authored], ask: ["Edit(//fixture/manual.json)"] } });
  expect(fs.readFileSync(oldFile, "utf8")).toBe(original);
  expect(warnings).toEqual([]);
});

it.each([false, true])("composes only the last settings argument (last inline %s)", inline => {
  const context = seat(), warnings: string[] = [];
  const first = '{"marker":"ignored"}', last = '{"marker":"effective"}';
  const firstArgs = inline ? ["--settings", first] : [`--settings=${first}`];
  const lastArgs = inline ? [`--settings=${last}`] : ["--settings", last];
  const composed = composeClaudeLaunchSettings([...firstArgs, ...lastArgs], context, context.openrigHome,
    warnings, settings => ({ ...settings, idleCompaction: false }));
  const expected = '{"marker":"effective","idleCompaction":false}';
  expect(composed).toEqual([...firstArgs, ...(inline ? [`--settings=${expected}`] : ["--settings", expected])]);
  expect(warnings).toEqual([]);
});

it.each([[false, false], [false, true], [true, false], [true, true]])(
  "the roster note reads the effective staged settings (last has roster %s, inline %s)", (lastHasRoster, inline) => {
    const context = seat(), warnings: string[] = [];
    const rule = "Edit(//fixture/workspace/rosters/*.json)";
    const value = (allow: string[]) => JSON.stringify({ custom: "x".repeat(70000), permissions: { allow } });
    const values = [value(lastHasRoster ? [] : [rule]), value(lastHasRoster ? [rule] : [])];
    const captured = transportClaudeSettings(values.flatMap(value => inline ? [`--settings=${value}`] : ["--settings", value]), context, warnings);
    expect(captured.join(" ")).not.toContain("permissions");
    const launch = { args: captured, warnings };
    const sentArgs = resumedClaudeArguments(launch, [], "same", undefined, undefined, undefined, context, undefined, [], [rule]);
    expect(continuationChoiceNotes(launch, "", undefined, { rules: [rule], sentArgs, seat: context })).toEqual(lastHasRoster
      ? ["This seat's permission choices no longer include the team's automatic roster edit allowance, so Claude may ask before editing the roster."] : []);
    expect(warnings).toEqual([]);
  });
