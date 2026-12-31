import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { CLAUDE_BYPASS_CONSENT } from "./fixtures/claude-bypass-consent.js";
import { CLAUDE_MCP_SERVER_PROMPT, CLAUDE_MCP_SERVER_PROMPT_NUMBERED, MINE_PROMPT_REASON } from "./fixtures/claude-mcp-server-prompt.js";

const token = "22222222-2222-4222-8222-222222222222";
const history = "Claude Code v2.1.303\n─────────\n❯ predecessor finished turn\n─────────\n  ⏵⏵ accept edits on (shift+tab to cycle)";
const binding: NodeBinding = { id: "binding", nodeId: "node", tmuxSession: "seat", tmuxPane: "%9",
  tmuxWindow: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/fixture", launchGeneration: 7 };
function fixture() {
  const capturePaneScreen = vi.fn(async (): Promise<string | null> => "operator@host$ ");
  const capturePaneContent = vi.fn(async () => history);
  const getPaneCommand = vi.fn(async () => "zsh");
  const getPanePid = vi.fn(async (): Promise<number | null> => 100);
  const listProcesses = vi.fn((): NativeProcessRow[] => { throw new Error("ps unavailable"); });
  const sendText = vi.fn(async () => ({ ok: true }));
  const tmux = { hasSession: vi.fn(async () => true), getPaneCommand, capturePaneContent, capturePaneScreen,
    sendText, sendKeys: vi.fn(async () => ({ ok: true })),
    listPanes: vi.fn(async () => [{ id: "%9" }]), getPanePid } as unknown as TmuxAdapter;
  const fail = () => { throw new Error("unexpected filesystem access"); };
  const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sessionIdFactory: () => token, sleep: async () => {},
    fsOps: { exists: () => false, readFile: fail, writeFile: fail, mkdirp: fail, copyFile: fail } });
  return { adapter, capturePaneScreen, capturePaneContent, getPaneCommand, getPanePid, listProcesses, sendText };
}
const launch = (adapter: ClaudeCodeAdapter, opts: Partial<Parameters<RuntimeAdapter["launchHarness"]>[1]> = {}) =>
  adapter.launchHarness(binding, { name: "seat", inPlace: true, ...opts });

function ownProcess(pid = 101): NativeProcessRow[] {
  const startedAt = "Mon Oct 19 21:30:00 2026";
  return [
    { pid: 100, ppid: 1, pgid: 100, tpgid: pid, executableName: "bash", command: "-bash", startedAt },
    { pid, ppid: 100, pgid: pid, tpgid: pid, executableName: "claude", command: `claude --session-id ${token}`, startedAt },
  ];
}

// Claude Code 2.1.309's Resume session picker, from dev50-qa's native capture of a bare `claude --resume` (100×80).
const resumePicker = (JSON.parse(readFileSync(new URL("./fixtures/claude-resume-picker-2.1.309.json", import.meta.url), "utf8")) as
  Record<string, string>).first100x80!;

describe("Claude's Resume session picker is not ready", () => {
  it.each(["adopted", "resume"])("checkReady waits for a person at the picker (%s)", async mode => {
    const f = fixture();
    f.capturePaneContent.mockResolvedValue(resumePicker);
    f.getPaneCommand.mockResolvedValue("claude");
    if (mode === "resume") await launch(f.adapter, { resumeToken: token });
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "claude_resume_selection_prompt" });
  });
});

describe("fresh in-place readiness requires current launch evidence", () => {
  it.each(["adopted", "ordinary-fresh", "resume", "fork"])("preserves %s readiness without reading the current frame", async mode => {
    const f = fixture();
    if (mode === "ordinary-fresh") await f.adapter.launchHarness(binding, { name: "seat" });
    if (mode === "resume") await launch(f.adapter, { resumeToken: token });
    if (mode === "fork") await f.adapter.launchHarness(binding, { name: "seat", forkSource: { kind: "native_id", value: token } });
    expect(await f.adapter.checkReady(binding)).toEqual({ ready: true });
    expect(f.capturePaneScreen).not.toHaveBeenCalled();
  });

  it.each(["id", "nodeId", "tmuxSession", "tmuxPane", "launchGeneration"] as const)("does not reuse an intent for a different %s", async field => {
    const f = fixture();
    await launch(f.adapter);
    const changed = { ...binding, [field]: field === "launchGeneration" ? 8 : "changed" };
    expect(await f.adapter.checkReady(changed)).toEqual({ ready: true });
    expect(f.capturePaneScreen).not.toHaveBeenCalled();
  });

  it("waits for the configured classic fork to draw its own frame", async () => {
    const f = fixture();
    const executable = "/opt/fixture/renamed-agent";
    const forkBinding = { ...binding, claudeExecutable: executable };
    const parent = "11111111-1111-4111-8111-111111111111";
    const startedAt = "Mon Oct 19 21:30:00 2026";
    f.listProcesses.mockReturnValue([
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "renamed-agent",
        command: `${executable} --resume ${parent} --fork-session --session-id ${token} --name seat`, startedAt },
    ]);
    expect(await f.adapter.launchHarness(forkBinding, {
      name: "seat", inPlace: true, forkSource: { kind: "native_id", value: parent },
    })).toMatchObject({ ok: true, resumeToken: token });
    expect(await f.adapter.checkReady(forkBinding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
    f.capturePaneScreen.mockResolvedValue("Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ accept edits on");
    expect(await f.adapter.checkReady(forkBinding)).toEqual({ ready: true });
  });

  // The continuation's other launches run the seat's configured executable too, so their records name it, as #3751's fork does.
  const renamed = "/opt/fixture/renamed-agent";
  const renamedProcess = (args: string): NativeProcessRow[] => {
    const startedAt = "Mon Oct 19 21:30:00 2026";
    return [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "renamed-agent", command: `${renamed} ${args}`, startedAt },
    ];
  };

  it("waits for a configured classic in-place launch to draw its own frame", async () => {
    const f = fixture();
    const configured = { ...binding, claudeExecutable: renamed };
    f.listProcesses.mockReturnValue(renamedProcess(`--session-id ${token} --name seat`));
    expect(await f.adapter.launchHarness(configured, { name: "seat", inPlace: true })).toMatchObject({ ok: true, resumeToken: token });
    expect(await f.adapter.checkReady(configured)).toMatchObject({ ready: false, code: "awaiting_runtime" });
    f.capturePaneScreen.mockResolvedValue("Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ accept edits on");
    expect(await f.adapter.checkReady(configured)).toEqual({ ready: true });
  });

  it("resumes a configured classic continuation at its headerless prompt", async () => {
    const f = fixture();
    const configured = { ...binding, claudeExecutable: renamed };
    f.getPaneCommand.mockResolvedValue("renamed-agent");
    f.capturePaneContent.mockResolvedValue("Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)");
    f.listProcesses.mockReturnValue(renamedProcess(`--resume ${token} --name seat`));
    expect(await f.adapter.launchHarness(configured, { name: "seat", inPlace: true, resumeToken: token }))
      .toMatchObject({ ok: true, resumeToken: token, launchedProcess: { pid: 101 } });
  });

  it.each(["fresh", "resume", "fork"] as const)("a %s launch returns the configured executable it ran, and none without one", async mode => {
    const opts = { name: "seat", inPlace: true, ...(mode === "resume" ? { resumeToken: token } : {}),
      ...(mode === "fork" ? { forkSource: { kind: "native_id" as const, value: "11111111-1111-4111-8111-111111111111" } } : {}) };
    expect(await fixture().adapter.launchHarness(binding, opts)).not.toHaveProperty("launchedExecutable");
    const kept = await fixture().adapter.launchHarness({ ...binding, claudeExecutable: renamed }, opts);
    expect(kept).toMatchObject({ ok: true, launchedExecutable: { path: renamed, isScript: false } });
    // #3766: the kept pane's resolved file is no launcher; one carried forward with it is passed on, as given.
    expect((kept as { launchedExecutable?: Record<string, unknown> }).launchedExecutable).not.toHaveProperty("launcher");
    expect(await fixture().adapter.launchHarness({ ...binding, claudeExecutable: renamed,
      claudeLauncher: { path: "/home/u/.local/bin/claude", how: "reconstructed when the pane was kept", reconstructed: true } }, opts))
      .toMatchObject({ ok: true, launchedExecutable: { path: renamed, launcher: "/home/u/.local/bin/claude",
        launcherHow: "reconstructed when the pane was kept", launcherReconstructed: true } });
  });

  // The configured executable is the path the running Claude was started from, so it can be a `#!` wrapper that keeps
  // argv[0] (as Nix's wrapProgram does). A wrapper is recorded as a script and its Claude proved as a managed script
  // launch's is; a wrapper never makes readiness worse than recording nothing did.
  const nixWrapper = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-claude-code-2.1.300/bin/claude";
  const configuredKinds = () => {
    const dir = mkdtempSync(join(tmpdir(), "configured-claude-"));
    const write = (name: string, text: string) => { const file = join(dir, name); writeFileSync(file, text, { mode: 0o755 }); return file; };
    const keepsArgv0 = write("claude", "#!/bin/sh\nexec -a \"$0\" /fixture/.local/share/claude/versions/2.1.300 \"$@\"\n");
    const absoluteExec = write("claude-wrap", "#!/bin/sh\nexec /opt/fixture/bin/claude \"$@\"\n");
    const bareExec = write("claude-bare", "#!/bin/sh\nexec claude \"$@\"\n");
    const binary = write("renamed-agent", "\u007fELF fixture");
    return [
      { kind: "a wrapper that keeps argv[0] and execs a native version", executable: keepsArgv0, script: true,
        argv0: keepsArgv0, osName: "2.1.300", osPath: "/fixture/.local/share/claude/versions/2.1.300" },
      { kind: "a wrapper that execs Claude by absolute path", executable: absoluteExec, script: true,
        argv0: "/opt/fixture/bin/claude", osName: "claude", osPath: "/opt/fixture/bin/claude" },
      { kind: "a wrapper that execs a bare claude", executable: bareExec, script: true,
        argv0: "claude", osName: "claude", osPath: "/opt/fixture/bin/claude" },
      { kind: "a directly configured binary", executable: binary, script: false,
        argv0: binary, osName: "renamed-agent", osPath: binary },
      { kind: "the Nix wrapper and its wrapped sibling", executable: nixWrapper, script: false,
        argv0: nixWrapper, osName: ".claude-wrapped", osPath: nixWrapper.replace(/claude$/, ".claude-wrapped") },
    ];
  };

  it.each(configuredKinds().map(c => [c.kind, c] as const))("a configured in-place launch through %s reads ready on its own frame", async (_kind, c) => {
    const f = fixture();
    const configured = { ...binding, claudeExecutable: c.executable };
    const startedAt = "Mon Oct 19 21:30:00 2026";
    f.listProcesses.mockReturnValue([
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: c.osName, executablePath: c.osPath,
        command: `${c.argv0} --session-id ${token} --name seat`, startedAt },
    ]);
    const launched = await f.adapter.launchHarness(configured, { name: "seat", inPlace: true });
    expect(await f.adapter.checkReady(configured)).toMatchObject({ ready: false, code: "awaiting_runtime" });
    f.capturePaneScreen.mockResolvedValue("Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ accept edits on");
    expect(await f.adapter.checkReady(configured)).toEqual({ ready: true });
    expect(launched).toMatchObject({ ok: true, launchedExecutable: { path: c.executable, isScript: c.script } });
  });

  it.each([null, "", "  "])("waits for a current frame even when its own process is running (%s)", async screen => {
    const f = fixture();
    f.listProcesses.mockReturnValue(ownProcess());
    f.capturePaneScreen.mockResolvedValue(screen);
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
    expect(f.capturePaneScreen).toHaveBeenCalledWith("%9", { joinWrappedLines: true });
    f.capturePaneScreen.mockResolvedValue(history);
    expect(await f.adapter.checkReady(binding)).toEqual({ ready: true });
  });
  it("does not admit the old frame when the current screen read fails", async () => {
    const f = fixture();
    f.capturePaneScreen.mockRejectedValue(new Error("capture unavailable"));
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
  });

  it.each(["❯ ", `❯ claude --permission-mode acceptEdits --session-id ${token} --name seat`])(
    "waits for Claude to draw its input when the launch process is stable but the shell still shows %s", async screen => {
      const f = fixture();
      f.getPaneCommand.mockResolvedValue("claude");
      f.capturePaneScreen.mockResolvedValue(screen);
      f.listProcesses.mockReturnValue(ownProcess());
      await launch(f.adapter);
      expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
      expect(f.listProcesses).toHaveBeenCalled();
      f.capturePaneScreen.mockResolvedValue("───────── seat ─\n❯ \n─────────\n  ⏵⏵ accept edits on (shift+tab to cycle)");
      expect(await f.adapter.checkReady(binding)).toEqual({ ready: true });
    },
  );

  it("does not borrow a predecessor's complete frame above a direct fresh launch command on a non-chevron prompt", async () => {
    const f = fixture();
    let sent = "";
    f.sendText.mockImplementation(async (_session: string, text: string) => { sent = text; return { ok: true }; });
    f.getPaneCommand.mockResolvedValue("claude");
    f.listProcesses.mockReturnValue(ownProcess());
    await launch(f.adapter);
    const retained = `${history}\noperator@host$ ${sent}`;
    f.capturePaneScreen.mockResolvedValue(retained);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
    expect(f.capturePaneScreen).toHaveBeenCalledWith("%9", { joinWrappedLines: true });
    f.capturePaneScreen.mockResolvedValue(`${retained}\n───────── seat ─\n❯ \n─────────`);
    expect(await f.adapter.checkReady(binding)).toEqual({ ready: true });
  });

  it("does not borrow a predecessor's complete frame above a staged fresh launch command on a non-chevron prompt", async () => {
    const stagedInvocation = "/bin/sh '/fixture/openrig-tmux-send-123.txt'";
    const capturePaneScreen = vi.fn(async (): Promise<string | null> => `${history}\noperator@host$ ${stagedInvocation}`);
    const tmux = {
      hasSession: vi.fn(async () => true),
      getPaneCommand: vi.fn(async () => "sh"),
      capturePaneContent: vi.fn(async () => history),
      capturePaneScreen,
      sendShellCommand: vi.fn(async (_session: string, _cmd: string, _before: unknown, options?: { onInvocation?: (inv: string) => void }) => {
        options?.onInvocation?.(stagedInvocation);
        return { ok: true };
      }),
      sendText: vi.fn(async () => ({ ok: true })),
      sendKeys: vi.fn(async () => ({ ok: true })),
      listPanes: vi.fn(async () => [{ id: "%9" }]),
      getPanePid: vi.fn(async () => 100),
    } as unknown as TmuxAdapter;
    const fail = () => { throw new Error("unexpected filesystem access"); };
    const managedBinding: NodeBinding = { ...binding, permissionMode: "acceptEdits" };
    const adapter = new ClaudeCodeAdapter({
      tmux, listProcesses: vi.fn(() => ownProcess()), sessionIdFactory: () => token, sleep: async () => {},
      claudeManagedLaunch: { prepare: async () => ({ command: (args: readonly string[]) => `claude ${args.join(" ")}`,
        assertCurrent: () => {}, configDir: "/fixture" }) } as never,
      fsOps: { exists: () => false, readFile: fail, writeFile: fail, mkdirp: fail, copyFile: fail },
    });
    await adapter.launchHarness(managedBinding, { name: "seat", inPlace: true });
    expect(await adapter.checkReady(managedBinding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
    expect(capturePaneScreen).toHaveBeenCalledWith("%9", { joinWrappedLines: true });
    capturePaneScreen.mockResolvedValue(`${history}\noperator@host$ ${stagedInvocation}\n───────── seat ─\n❯ \n─────────`);
    expect(await adapter.checkReady(managedBinding)).toEqual({ ready: true });
  });

  it.each([
    ["retained header", "Claude Code v2.1.303"],
    ["retained input frame", "─────────\n❯ predecessor finished turn\n─────────"],
    ["retained header and frame", history],
  ].flatMap(([name, retained]) => [
    { name: `${name}, direct launch`, screen: `${retained}\n❯ claude --permission-mode acceptEdits --session-id ${token} --name seat` },
    { name: `${name}, script launch`, screen: `${retained}\n❯ /bin/sh fixture-launch.txt` },
  ]))("does not combine $name with a shell prompt", async ({ screen }) => {
    const f = fixture();
    f.getPaneCommand.mockResolvedValue("claude");
    f.capturePaneScreen.mockResolvedValue(screen);
    f.listProcesses.mockReturnValue(ownProcess());
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
    f.capturePaneScreen.mockResolvedValue(`${screen}\n───────── seat ─\n❯ \n─────────`);
    expect(await f.adapter.checkReady(binding)).toEqual({ ready: true });
  });

  it("waits for the full input frame after Claude draws a header and prompt", async () => {
    const f = fixture();
    f.getPaneCommand.mockResolvedValue("claude");
    f.listProcesses.mockReturnValue(ownProcess());
    await launch(f.adapter);
    f.capturePaneScreen.mockResolvedValue("Claude Code v2.1.303\n❯ ");
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
    f.capturePaneScreen.mockResolvedValue("Claude Code v2.1.303\n─────────\n❯ ");
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
    f.capturePaneScreen.mockResolvedValue("Claude Code v2.1.303\n─────────\n❯ Try \"explain this codebase\"\n─────────");
    expect(await f.adapter.checkReady(binding)).toEqual({ ready: true });
  });

  it.each([history,
    "Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ auto mode on (shift+tab to cycle)",
    "Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ accept edits on (shift+tab to cycle)",
    "Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)",
  ])("accepts a current prompt once its own stable process is confirmed: %s", async screen => {
    const f = fixture();
    f.getPaneCommand.mockResolvedValue("sh");
    f.capturePaneScreen.mockResolvedValue(screen);
    f.listProcesses.mockReturnValue(ownProcess());
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toEqual({ ready: true });
  });

  it("does not admit a ready-looking current frame while the process changes between observations", async () => {
    const f = fixture();
    f.capturePaneScreen.mockResolvedValue(history);
    let pid = 100;
    f.listProcesses.mockImplementation(() => ownProcess(++pid));
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
  });

  it("waits for an interactive frame after the new Claude process starts", async () => {
    const f = fixture();
    f.getPaneCommand.mockResolvedValue("claude");
    f.capturePaneScreen.mockResolvedValue("Claude Code v2.1.303\nStarting...");
    f.listProcesses.mockReturnValue(ownProcess());
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
    f.capturePaneScreen.mockResolvedValue(history);
    expect(await f.adapter.checkReady(binding)).toEqual({ ready: true });
  });

  it.each([
    ["Accessing workspace:\nYes, I trust this folder", "trust_gate"],
    ["new MCP servers found in .mcp.json\nSelect any you wish to enable\nEnter to confirm", "mcp_gate"],
    [CLAUDE_MCP_SERVER_PROMPT, "mcp_gate"],
    [CLAUDE_MCP_SERVER_PROMPT_NUMBERED, "mcp_gate"],
    [CLAUDE_BYPASS_CONSENT, "bypass_consent_gate"],
    ["How would you like to resume?\n❯ Resume from summary\n  Resume full session as-is", "claude_resume_selection_prompt"],
    [resumePicker, "claude_resume_selection_prompt"],
    ["● Not logged in · Please run /login\n❯\u00a0", "login_required"],
    ["No conversation found", "no_conversation_found"],
  ])("does not replace a visible gate with the history fallback: %s", async (screen, code) => {
    const f = fixture();
    f.capturePaneScreen.mockResolvedValue(screen);
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code });
  });

  // A restart in place whose own Claude process is proved, stopped at the prompt for one project MCP server: the prompt's
  // focused choice ("❯ Continue without using this MCP server") is not Claude's input box, so the seat is not ready, and the
  // reason names the server.
  it.each([CLAUDE_MCP_SERVER_PROMPT, CLAUDE_MCP_SERVER_PROMPT_NUMBERED])("waits for the person at the prompt for one MCP server, with its own process confirmed: %s", async screen => {
    const f = fixture();
    f.getPaneCommand.mockResolvedValue("sh");
    f.capturePaneScreen.mockResolvedValue(screen);
    f.listProcesses.mockReturnValue(ownProcess());
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toEqual({ ready: false, code: "mcp_gate", reason: MINE_PROMPT_REASON });
  });

  it("does not promote a historically blocked result from a ready-looking current frame", async () => {
    const f = fixture();
    f.capturePaneContent.mockResolvedValue("Accessing workspace:\nYes, I trust this folder");
    f.capturePaneScreen.mockResolvedValue(history);
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "trust_gate" });
    expect(f.capturePaneScreen).not.toHaveBeenCalled();
  });

  it.each(["claude", "claude --unrecognized-option opaque --session-id apparent-token"].flatMap(command => [
    { frame: "unavailable", screen: null },
    { frame: "header", screen: history },
    { frame: "auto", screen: "Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ auto mode on (shift+tab to cycle)" },
    { frame: "accept-edits", screen: "Restored conversation\n─────────\n❯ \n─────────\n  ⏵⏵ accept edits on (shift+tab to cycle)" },
  ].map(frame => ({ command, ...frame }))))("keeps unknown identity unknown: $command ($frame)", async ({ command, screen }) => {
      const f = fixture();
      f.getPaneCommand.mockResolvedValue("sh");
      f.capturePaneScreen.mockResolvedValue(screen);
      const startedAt = "Mon Oct 19 21:30:00 2026";
      f.listProcesses.mockReturnValue([
        { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
        { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "claude", command, startedAt },
      ]);
      await launch(f.adapter);
      expect(await f.adapter.checkReady(binding), JSON.stringify({ command, screen })).toMatchObject({ ready: false, code: "awaiting_runtime" });
  });

  it.each(["missing-pane-pid", "missing-pane-row", "background-claude"])("does not claim absence from incomplete pane evidence: %s", async mode => {
    const f = fixture();
    f.getPaneCommand.mockResolvedValue("sh");
    f.capturePaneScreen.mockResolvedValue("❯ ");
    const startedAt = "Mon Oct 19 21:30:00 2026";
    f.listProcesses.mockReturnValue(mode === "missing-pane-row" ? [] : [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 100, executableName: "bash", command: "-bash", startedAt },
      ...(mode === "background-claude" ? [
        { pid: 101, ppid: 100, pgid: 101, tpgid: 100, executableName: "claude", command: "claude", startedAt },
      ] : []),
    ]);
    if (mode === "missing-pane-pid") f.getPanePid.mockResolvedValue(null);
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
  });

  it("does not use unavailable-screen fallback for a positively different launch identity", async () => {
    const f = fixture();
    f.capturePaneScreen.mockResolvedValue(null);
    const startedAt = "Mon Oct 19 21:30:00 2026";
    f.listProcesses.mockImplementation(() => [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "claude", command: "claude --session-id different-token", startedAt },
    ]);
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "claude_launch_identity_conflict" });
  });

  it("keeps a positively different runtime blocked despite unavailable screen evidence", async () => {
    const f = fixture();
    f.capturePaneScreen.mockResolvedValue(null);
    const startedAt = "Mon Oct 19 21:30:00 2026";
    f.listProcesses.mockReturnValue([
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "codex", command: "codex resume other-token",
        argv: ["codex", "resume", "other-token"], startedAt },
    ]);
    await launch(f.adapter);
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "claude_launch_identity_conflict" });
  });

  it("does not carry a ready observation across a replacement launch", async () => {
    const f = fixture();
    await launch(f.adapter);
    f.capturePaneScreen.mockImplementation(async () => {
      await f.adapter.launchHarness(binding, { name: "replacement" });
      return history;
    });
    expect(await f.adapter.checkReady(binding)).toMatchObject({ ready: false, code: "awaiting_runtime" });
  });
});
