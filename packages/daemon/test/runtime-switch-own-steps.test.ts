import { describe, expect, it, vi } from "vitest";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { runtimeSwitchOwnStepRules } from "../src/domain/seat-runtime-switch-service.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";

// A seat in Manual that moved to another account stalled on its successor's own switch steps (its identity read, then the
// switch's confirmation), which asked with nobody to answer them. The successor's launch now carries those steps as allow
// rules in its one --settings value, beside the seat's own rules, while its permission mode stays the seat's.
const name = "dev-builder@workshop";
const token = "00000000-0000-4000-8000-000000004744";
const rules = runtimeSwitchOwnStepRules(name, "01JSWITCH0000000000000000");

function launch(extra: Partial<NodeBinding>) {
  const sent: string[][] = [];
  const tmux = {
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async () => "sh"),
    capturePaneContent: vi.fn(async () => ""),
    getPanePid: vi.fn(async () => 100),
    listPanes: vi.fn(async () => [{ id: "%1" }]),
    sendShellCommand: vi.fn(async () => ({ ok: false as const, message: "inert boundary" })),
    sendText: vi.fn(async () => ({ ok: false as const, message: "inert boundary" })),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
  } as unknown as TmuxAdapter;
  const adapter = new ClaudeCodeAdapter({ tmux, sleep: async () => {}, sessionIdFactory: () => token,
    claudeManagedLaunch: { prepare: async () => ({ command: (args: readonly string[]) => { sent.push([...args]); return "claude"; },
      assertCurrent: () => {}, configDir: "/fixture" }) } as never,
    fsOps: { exists: () => false, readFile: () => "", writeFile: () => {}, mkdirp: () => {}, copyFile: () => {} } });
  const binding: NodeBinding = { id: "binding", nodeId: "node", tmuxSession: "openrig-switch-01jswitch", tmuxPane: "%1", tmuxWindow: null,
    cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/fixture", permissionMode: "manual", ...extra };
  return { adapter, binding, sent };
}

const settingsOf = (args: string[]) => {
  const at = args.indexOf("--settings");
  return (at < 0 ? {} : JSON.parse(args[at + 1]!)) as { permissions?: { allow?: string[]; deny?: string[] } };
};

describe("a runtime switch's Claude successor runs its own switch steps without a prompt", () => {
  it("in Manual: the launch allows exactly those steps, and the mode stays Manual", async () => {
    const { adapter, binding, sent } = launch({ runtimeSwitchAllow: rules });
    await adapter.launchHarness(binding, { name });
    expect(sent).toHaveLength(1);
    const args = sent[0]!;
    expect(args.slice(args.indexOf("--permission-mode"), args.indexOf("--permission-mode") + 2)).toEqual(["--permission-mode", "manual"]);
    const allow = settingsOf(args).permissions?.allow ?? [];
    expect(allow).toEqual(expect.arrayContaining(rules));
    // Not the team default's whole rig family: the seat's Manual choice covers every other rig command.
    expect(allow).not.toContain("Bash(rig:*)");
    expect(allow.filter((rule) => rule.startsWith("Bash("))).toEqual(rules);
  });

  it("beside the seat's own rules, whose deny still stands", async () => {
    const own = { allow: ["Read(./work/**)"], deny: ["Bash(rig queue show:*)"] };
    const { adapter, binding, sent } = launch({ runtimeSwitchAllow: rules, claudePermissions: own });
    await adapter.launchHarness(binding, { name });
    const permissions = settingsOf(sent[0]!).permissions!;
    expect(permissions.allow).toEqual(expect.arrayContaining([...own.allow, ...rules]));
    expect(permissions.deny).toEqual(own.deny);
  });

  it("an ordinary launch in Manual allows none of them", async () => {
    const { adapter, binding, sent } = launch({});
    await adapter.launchHarness(binding, { name });
    const allow = settingsOf(sent[0]!).permissions?.allow ?? [];
    for (const rule of rules) expect(allow).not.toContain(rule);
  });

  it("names the switch in its confirmation rule, and leaves that rule out for a seat reference a rule can't spell", () => {
    expect(rules).toEqual(["Bash(rig whoami:*)", `Bash(rig seat set-runtime ${name} --confirm 01JSWITCH0000000000000000:*)`,
      "Bash(rig queue whoami:*)", "Bash(rig queue list:*)", "Bash(rig queue show:*)"]);
    expect(runtimeSwitchOwnStepRules("dev builder(x)@workshop", "01JSWITCH0000000000000000"))
      .toEqual(["Bash(rig whoami:*)", "Bash(rig queue whoami:*)", "Bash(rig queue list:*)", "Bash(rig queue show:*)"]);
  });
});
