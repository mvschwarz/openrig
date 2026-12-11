import { describe, expect, it, vi } from "vitest";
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
function launch(extra: Partial<NodeBinding>) {
  const sent: string[][] = [];
  const typed: string[] = [];
  const tmux = {
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async () => "sh"),
    capturePaneContent: vi.fn(async () => ""),
    getPanePid: vi.fn(async () => 100),
    listPanes: vi.fn(async () => [{ id: "%1" }]),
    sendShellCommand: vi.fn(async () => ({ ok: false as const, message: "inert boundary" })),
    sendText: vi.fn(async (_session: string, command: string) => { typed.push(command); return { ok: false as const, message: "inert boundary" }; }),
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
