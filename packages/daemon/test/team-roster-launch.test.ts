import { describe, expect, it, vi } from "vitest";
import { resumedClaudeArguments } from "../src/domain/claude-continuation-launch.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { shellWords } from "../src/adapters/shell-quote.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";

// A starter or factory lead writes the team's roster, <workspace.root>/rosters/<rig>.json, on its first move. That file is
// outside the project folder, so on the team default its launch allows that one write; a seat with its own permission choice
// keeps that choice alone.
const name = "dev-build@starter";
const token = "00000000-0000-4000-8000-000000000301";

// A seat on the team default has no permission mode of its own, so it takes the classic launch: one shell command typed into
// its pane (sendText here, with no launch environment). A seat with a mode takes the managed launch (`sent`).
function launch(extra: Partial<NodeBinding>, accepted = false) {
  const sent: string[][] = [];
  const typed: string[] = [];
  const tmux = {
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async () => accepted ? "claude" : "sh"),
    capturePaneContent: vi.fn(async () => accepted ? "Claude Code v2.1.316\n────────────────────────────────────────\n❯\n────────────────────────────────────────\n  ⏵⏵ accept edits on" : ""),
    getPanePid: vi.fn(async () => accepted ? null : 100),
    listPanes: vi.fn(async () => [{ id: "%1" }]),
    sendShellCommand: vi.fn(async () => ({ ok: false as const, message: "inert boundary" })),
    sendText: vi.fn(async (_session: string, command: string) => { typed.push(command); return accepted ? { ok: true as const } : { ok: false as const, message: "inert boundary" }; }),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
  } as unknown as TmuxAdapter;
  const adapter = new ClaudeCodeAdapter({ tmux, sleep: async () => {}, sessionIdFactory: () => token,
    restoreReadPolicy: () => ({ workspaceRoot: "/fixture/workspace" }),
    claudeManagedLaunch: { prepare: async () => ({ command: (args: readonly string[]) => { sent.push([...args]); return "claude"; },
      assertCurrent: () => {}, configDir: "/fixture" }) } as never,
    fsOps: { exists: () => false, readFile: () => "", writeFile: () => {}, mkdirp: () => {}, copyFile: () => {} } } as never);
  const binding: NodeBinding = { id: "binding", nodeId: "node", tmuxSession: name, tmuxPane: "%1", tmuxWindow: null,
    cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/fixture/project", ...extra };
  return { adapter, binding, sent, typed };
}

const allowOf = (args: string[]) => {
  const at = args.indexOf("--settings");
  return ((at < 0 ? {} : JSON.parse(args[at + 1]!)) as { permissions?: { allow?: string[] } }).permissions?.allow ?? [];
};

describe("the team's roster file at launch", () => {
  it("on the team default, the launch allows writing the team's roster and nothing else outside the project", async () => {
    const { adapter, binding, sent, typed } = launch({ teamPermissionDefault: true });
    await adapter.launchHarness(binding, { name });
    expect(sent).toEqual([]);
    expect(typed).toHaveLength(1);
    const allow = allowOf(shellWords(typed[0]!));
    expect(allow).toContain("Edit(//fixture/workspace/rosters/*.json)");
    expect(allow.filter((rule) => rule.startsWith("Edit("))).toEqual(["Edit(//fixture/workspace/rosters/*.json)"]);
  });

  it("a seat with its own permission mode gets no roster rule", async () => {
    const { adapter, binding, sent } = launch({ teamPermissionDefault: true, permissionMode: "manual" });
    await adapter.launchHarness(binding, { name });
    expect(allowOf(sent[0]!).some((rule) => rule.includes("/rosters/"))).toBe(false);
  });
});

describe("a continuation uses the selected roster allowance", () => {
  it.each(["settings", "allowedTools", "allowed-tools"])("reconciles the previous automatic allowance in %s and preserves other rules", async form => {
    const roster = "Edit(//fixture/workspace/rosters/*.json)";
    const authored = "Read(//fixture/reference.md)";
    const settings = { permissions: { allow: form === "settings" ? [roster, authored] : [authored],
      ask: ["Edit(//fixture/manual.json)"], deny: ["Read(//fixture/private.txt)"] }, statusLine: { type: "command", command: "status" } };
    const captured = ["--settings", JSON.stringify(settings), ...(form === "settings" ? [] : [`--${form}`, roster, "Read(//fixture/another.md)"])];
    const { adapter, binding, typed } = launch({ teamPermissionDefault: false, launchPosture: "floor",
      claudeExecutable: "/fixture/claude", claudeLaunch: { args: captured, warnings: [] } }, true);
    const result = await adapter.launchHarness(binding, { name, resumeToken: token });
    expect(result).toMatchObject({ ok: true, warnings: expect.arrayContaining([expect.stringContaining("no longer include the team's automatic roster edit allowance")]) });
    expect(typed).toHaveLength(1);
    const args = shellWords(typed[0]!);
    const current = JSON.parse(args[args.indexOf("--settings") + 1]!);
    expect(current.permissions.allow).toContain(authored);
    expect(current.permissions.allow).not.toContain(roster);
    expect(args).not.toContain(roster);
    expect(current.permissions.ask).toEqual(settings.permissions.ask);
    expect(current.permissions.deny).toEqual(settings.permissions.deny);
    expect(current.statusLine).toEqual(settings.statusLine);
    if (form !== "settings") expect(args).toContain("Read(//fixture/another.md)");
  });
});

it.each(["settings", "allowedTools"])("provider resume reconciles the automatic roster rule in %s", async form => {
  const roster = "Edit(//fixture/workspace/rosters/*.json)";
  const authored = "Read(//fixture/reference.md)";
  const settings = { permissions: { allow: form === "settings" ? [roster, authored] : [authored] } };
  const sent: string[][] = [];
  const tmux = { sendShellCommand: vi.fn(async () => ({ ok: true as const })),
    getPaneCommand: async () => "claude", getPanePid: async () => null,
    capturePaneContent: async () => "Claude Code v2.1.316\n────────────────────────────────────────\n❯\n────────────────────────────────────────\n  ⏵⏵ accept edits on",
  } as unknown as TmuxAdapter;
  const adapter = new ClaudeResumeAdapter(tmux, {
    restoreReadPolicy: () => ({ workspaceRoot: "/fixture/workspace" }),
    claudeManagedLaunch: { prepare: async () => ({ command: (args: readonly string[]) => { sent.push([...args]); return "claude"; },
      assertCurrent: () => {}, configDir: "/fixture" }) } as never,
  });
  const args: Parameters<ClaudeResumeAdapter["resume"]> = [name, "claude_id", token, "/fixture/project", "floor"];
  args[6] = "manual";
  args[7] = "node";
  args[11] = false;
  args[16] = "/fixture/claude";
  args[19] = { args: ["--settings", JSON.stringify(settings), ...(form === "settings" ? [] : ["--allowedTools", roster])], warnings: [] };
  const result = await adapter.resume(...args);
  expect(result).toMatchObject({ ok: true, warnings: expect.arrayContaining([expect.stringContaining("no longer include the team's automatic roster edit allowance")]) });
  expect(sent).toHaveLength(1);
  expect(allowOf(sent[0]!)).toContain(authored);
  expect(allowOf(sent[0]!)).not.toContain(roster);
  expect(sent[0]).not.toContain(roster);
});

it("keeps an explicitly authored current roster rule after reconciling captured automatic rules", () => {
  const roster = "Edit(//fixture/workspace/rosters/*.json)";
  const policy = { lists: { allow: [roster, "Read(//fixture/reference.md)"] }, hooks: [] };
  const captured = { args: [`--settings=${JSON.stringify({ permissions: { allow: [roster] }, custom: "keep" })}`,
    `--allowed-tools=${roster}`], warnings: [] };
  const sent = resumedClaudeArguments(captured, [], token, undefined, undefined, undefined, undefined, policy, [], [roster]);
  const settings = JSON.parse(sent.find(a => a.startsWith("--settings="))!.slice("--settings=".length));
  expect(settings.permissions.allow).toEqual(policy.lists.allow);
  expect(settings.custom).toBe("keep");
  expect(sent).not.toContain(`--allowed-tools=${roster}`);
});

it("reapplies the eligible team's roster rule exactly once on repeated continuation", () => {
  const roster = "Edit(//fixture/workspace/rosters/*.json)";
  const original = { args: [`--allowedTools=${roster}`, "--model", "opus"], warnings: [] };
  const sent = resumedClaudeArguments(original, [], token, undefined, undefined, undefined, undefined, undefined, [roster], [roster]);
  expect(sent).toEqual(["--model", "opus", "--allowedTools", roster, "--resume", token]);
  const continued = { args: sent.slice(0, -2), warnings: [] };
  expect(resumedClaudeArguments(continued, [], token, undefined, undefined, undefined, undefined, undefined, [roster], [roster]))
    .toEqual(sent);
});
