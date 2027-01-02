import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../src/client.js";
import { openTerminalWindow, type WindowDeps } from "../src/terminal-window.js";

function fixture(options: { ghostty?: string; herdr?: boolean } = {}) {
  const panes = ["tui", "advisor", "operator"].map(seat => ({ seat, label: seat, paneCommand: `tmux attach-session -t '=fixture-${seat}'` }));
  const composed = { id: "kernel", localTmuxServer: undefined as string[] | undefined, opened: panes, pages: [panes], columns: 3, absent: [], degraded: [] };
  const preview = { planId: "bound-plan", composed, status: { launch: { socketPath: "/daemon home/herdr.sock", session: "daemon-session" } } };
  const get = vi.fn(async (url: string): Promise<{ status: number; data: unknown }> => ({
    status: 200,
    data: url.includes("preview") ? preview : { providers: [{ liveness: { alive: true } }] },
  }));
  const post = vi.fn(async (): Promise<{ status: number; data: unknown }> => ({
    status: 200,
    data: { provider: "herdr", ok: true, opened: panes.map(p => p.seat), absent: [], degraded: [], pages: 1 },
  }));
  const client = { baseUrl: "http://localhost:7433", isLocalInstance: vi.fn(async () => true), get, post } as unknown as DaemonClient;
  const exec = vi.fn(async (file: string, args: string[]) => {
    if (file === "/usr/bin/env" && args.at(-1) === "list") return JSON.stringify({ result: { workspaces: [] } });
    if (args.includes("--version")) {
      if (options.herdr === false) throw new Error("not installed");
      return "herdr 0.9.3";
    }
    if (file === "/usr/libexec/PlistBuddy") return options.ghostty ?? "1.3.0";
    if (file === "/bin/launchctl") return "Aqua\n";
    if (file === "/usr/bin/osascript") return "window";
    if (file === "/bin/sh") return args[1] === "command -v herdr" ? "/fixture/bin/herdr" : "/fixture/bin/tmux";
    return "";
  });
  const exists = vi.fn((file: string) => {
    if (file.includes("Ghostty.app")) return !!options.ghostty;
    if (file.includes("iTerm.app")) return true;
    return false;
  });
  const deps: WindowDeps = {
    platform: "darwin",
    env: { HOME: "/fixture", TERM_PROGRAM: "vscode" },
    exists,
    exec,
    launch: vi.fn(async () => {}),
    sleep: vi.fn(async () => {}),
    herdrConfig: vi.fn(() => "/fixture/private herdr.toml"),
    id: () => "owned-test",
  };
  return { client, deps, get, post, exec, exists, preview };
}

describe("terminal.macos_app window choice", () => {
  it("lets an explicit iTerm2 choice win over an installed Ghostty", async () => {
    const f = fixture({ ghostty: "1.3.0" });
    f.deps.macosApp = "iterm2";
    const result = await openTerminalWindow(f.client, "saved:kernel", undefined, f.deps);
    expect(result).toMatchObject({ ok: true, window: { app: "iTerm2", surface: "window" } });
    const launch = f.exec.mock.calls.find(([file]) => file === "/usr/bin/osascript")!;
    expect(launch[1][1]).toContain('tell application "iTerm"');
    expect(launch[1][1]).toContain("create window with default profile command");
    expect(launch[1][1]).not.toContain('tell application "Ghostty"');
    expect(launch[1][1]).not.toContain('tell application "Terminal"');
    expect(f.exists.mock.calls.some(([file]) => file === "/Applications/iTerm.app")).toBe(true);
  });

  it("runs a compound attach command through iTerm2's AppleScript command parameter", async () => {
    const f = fixture({ ghostty: "1.3.0" });
    f.deps.macosApp = "iterm2";
    f.deps.herdrConfig = (socket, columns) => columns === 160 ? "/fixture/wide.toml" : "/fixture/narrow.toml";
    await openTerminalWindow(f.client, "saved:kernel", undefined, f.deps);
    const launch = f.exec.mock.calls.find(([file]) => file === "/usr/bin/osascript")!;
    const command = launch[1][2] as string;
    expect(command).toContain("set -- $(stty size 2>/dev/null)");
    expect(command).toContain("HERDR_SOCKET_PATH=");
    expect(command).toContain("/daemon home/herdr.sock");
    expect(command).toContain("/fixture/bin/herdr");
    expect(command.startsWith("/bin/sh -c ")).toBe(true);
    expect(launch[1][1]).toContain("create window with default profile command (item 1 of argv)");
  });

  it("keeps the unset matrix: Terminal caller stays in Terminal with Ghostty installed", async () => {
    const f = fixture({ ghostty: "1.3.0" });
    f.deps.macosApp = "";
    f.deps.env = { HOME: "/fixture", TERM_PROGRAM: "Apple_Terminal" };
    const result = await openTerminalWindow(f.client, "saved:kernel", undefined, f.deps);
    expect(result).toMatchObject({ ok: true, window: { app: "Terminal" } });
    const launch = f.exec.mock.calls.find(([file]) => file === "/usr/bin/osascript")!;
    expect(launch[1][1]).toContain('tell application "Terminal"');
    expect(launch[1][1]).not.toContain('tell application "Ghostty"');
    expect(f.exec.mock.calls.some(([file]) => file === "/usr/libexec/PlistBuddy")).toBe(false);
  });

  it("keeps the unset matrix: desktop caller prefers Ghostty when scriptable", async () => {
    const f = fixture({ ghostty: "1.3.0" });
    f.deps.macosApp = "";
    f.deps.env = { HOME: "/fixture", TERM_PROGRAM: "iTerm.app" };
    const result = await openTerminalWindow(f.client, "saved:kernel", undefined, f.deps);
    expect(result).toMatchObject({ ok: true, window: { app: "Ghostty" } });
    const launch = f.exec.mock.calls.find(([file]) => file === "/usr/bin/osascript")!;
    expect(launch[1][1]).toContain('tell application "Ghostty"');
  });

  it("lets explicit Terminal win over installed Ghostty for a desktop caller", async () => {
    const f = fixture({ ghostty: "1.3.0" });
    f.deps.macosApp = "terminal";
    f.deps.env = { HOME: "/fixture", TERM_PROGRAM: "vscode" };
    const result = await openTerminalWindow(f.client, "saved:kernel", undefined, f.deps);
    expect(result).toMatchObject({ ok: true, window: { app: "Terminal" } });
    const launch = f.exec.mock.calls.find(([file]) => file === "/usr/bin/osascript")!;
    expect(launch[1][1]).toContain('tell application "Terminal"');
    expect(launch[1][1]).not.toContain('tell application "Ghostty"');
  });

  it("refuses a missing iTerm2 without opening another app", async () => {
    const f = fixture({ ghostty: "1.3.0" });
    f.deps.macosApp = "iterm2";
    f.deps.exists = (file: string) => file.includes("Ghostty.app");
    const result = await openTerminalWindow(f.client, "saved:kernel", undefined, f.deps);
    expect(result).toMatchObject({ ok: false, windowAttempted: false, code: "terminal_window_failed" });
    expect(result.error).toContain("iTerm2 is not installed");
    expect(result.error).toContain("run: env -u TMUX -u HERDR_SESSION -u HERDR_SOCKET_PATH HERDR_SOCKET_PATH='/daemon home/herdr.sock'");
    expect(f.exec.mock.calls.some(([file]) => file === "/usr/bin/osascript")).toBe(false);
    expect(f.post).not.toHaveBeenCalled();
  });

  it("refuses a missing Ghostty choice without falling back to Terminal", async () => {
    const f = fixture();
    f.deps.macosApp = "ghostty";
    f.deps.exists = () => false;
    const result = await openTerminalWindow(f.client, "saved:kernel", undefined, f.deps);
    expect(result).toMatchObject({ ok: false, windowAttempted: false });
    expect(result.error).toContain("Ghostty is not installed");
    expect(result.error).toContain("run:");
    expect(f.exec.mock.calls.some(([file]) => file === "/usr/bin/osascript")).toBe(false);
    expect(f.post).not.toHaveBeenCalled();
  });

  it("refuses an unscriptable Ghostty choice without falling back to Terminal", async () => {
    const f = fixture({ ghostty: "1.2.0" });
    f.deps.macosApp = "ghostty";
    const result = await openTerminalWindow(f.client, "saved:kernel", undefined, f.deps);
    expect(result).toMatchObject({ ok: false, windowAttempted: false });
    expect(result.error).toContain("supported scripting interface");
    expect(result.error).toContain("run:");
    expect(f.exec.mock.calls.some(([file]) => file === "/usr/bin/osascript")).toBe(false);
    expect(f.post).not.toHaveBeenCalled();
  });

  it.each(["message", "stderr"])("reports Automation denial for iTerm2 with the manual command, never a false success (%s)", async where => {
    const f = fixture({ ghostty: "1.3.0" });
    f.deps.macosApp = "iterm2";
    const denied = "Not authorized to send Apple events. (-1743)";
    const original = f.deps.exec;
    f.deps.exec = vi.fn(async (file, args, timeoutMs) => {
      if (file === "/usr/bin/osascript") {
        throw where === "message" ? new Error(denied) : Object.assign(new Error("command failed"), { stderr: denied });
      }
      return original(file, args, timeoutMs);
    });
    const result = await openTerminalWindow(f.client, "saved:kernel", undefined, f.deps);
    expect(result).toMatchObject({ ok: false, windowAttempted: true });
    expect(result.error).not.toMatch(/ok:\s*true/i);
    expect(result.notes?.join(" ")).toContain("System Settings > Privacy & Security > Automation");
    expect(result.notes?.join(" ")).toContain("run: env -u TMUX -u HERDR_SESSION -u HERDR_SOCKET_PATH HERDR_SOCKET_PATH='/daemon home/herdr.sock'");
    expect(vi.mocked(f.deps.exec).mock.calls.filter(([file]) => file === "/usr/bin/osascript")).toHaveLength(1);
    expect(f.post).not.toHaveBeenCalled();
  });
});
