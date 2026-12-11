import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../src/client.js";
import { openTerminalWindow, type WindowDeps } from "../src/terminal-window.js";
import { exactSessionTarget, tmuxAttachArgv } from "../src/tmux-attachment.js";
import { bindNativeSessionName } from "@openrig/daemon/windows-launch";
import { composeView } from "../../daemon/src/domain/terminal/view-composer.js";

const psmux = "C:\\Program Files\\psmux\\psmux.exe";
const server = ["-L", "owned"];
const wt = "C:\\Users\\person\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe";

function setup(composed: ReturnType<typeof composeView>, env: NodeJS.ProcessEnv = { SystemRoot: "C:\\Windows" }) {
  const launch = vi.fn(async (_file: string, _args: string[]) => {});
  const exec = vi.fn(async (file: string, args: string[]) => {
    if (file === "C:\\Windows\\System32\\where.exe" && args[0] === "wt.exe") return `${wt}\r\n`;
    throw new Error(`unexpected ${file}`);
  });
  const deps = { platform: "win32", env, exists: () => false, exec, launch, sleep: async () => {}, id: () => "id", herdrConfig: () => "", columns: async () => 120 } as WindowDeps;
  const remote = composed.opened.flatMap(({ seat, host }) => host ? [{ seat, host }] : []);
  const get = vi.fn(async () => ({ status: 200, data: { planId: "plan", status: {}, tmux: { mode: "inherit" }, composed, remote } }));
  const client = { baseUrl: "http://127.0.0.1:7433", isLocalInstance: async () => true, get } as unknown as DaemonClient;
  return { deps, client, launch, get };
}

/** wt.exe's subcommands, split at its unescaped ';' separators. */
function commands(args: string[]): string[][] {
  const out: string[][] = [[]];
  for (const arg of args) arg === ";" ? out.push([]) : out.at(-1)!.push(arg);
  return out;
}

describe("Windows Terminal view", () => {
  it("tiles each local seat in one window with a psmux attach to its own session", async () => {
    const seats = ["one", "two", "three", "four", "five"];
    const composed = composeView("saved:fixture", seats.map((seat, index) => ({
      seat, label: `${seat};label`, tmuxSession: seat === "five" ? "five|logical" : seat, host: null, readOnly: index % 2 === 1, alive: true,
    })), { resolveHost: () => null, panesPerPage: 16, localTmux: psmux, localTmuxServer: server, pinWritableSeats: true });
    composed.columns = 2;
    const { deps, client, launch } = setup(composed);

    const result = await openTerminalWindow(client, "saved:fixture", undefined, deps);

    expect(result).toMatchObject({ ok: true, provider: "tmux", opened: seats, pages: 1, window: { app: "Windows Terminal" } });
    expect(launch).toHaveBeenCalledOnce();
    const [file, args] = launch.mock.calls[0]!;
    expect(file).toBe(wt);
    const steps = commands(args);
    const attach = (seat: string, session: string, readOnly: boolean) => [
      "--title", `${seat}\\;label`, "--suppressApplicationTitle",
      psmux, ...server, "attach-session", ...(readOnly ? ["-r"] : []), "-t", exactSessionTarget(bindNativeSessionName(session).physical),
    ];
    // Three rows of two columns: rows are split first, then each row's columns from the bottom row up.
    expect(steps).toEqual([
      ["--window", "new", "new-tab", ...attach("one", "one", false)],
      ["split-pane", "-H", "--size", String(2 / 3), ...attach("three", "three", false)],
      ["split-pane", "-H", "--size", String(1 / 2), ...attach("five", "five|logical", false)],
      ["move-focus", "up"],
      ["split-pane", "-V", "--size", String(1 / 2), ...attach("four", "four", true)],
      ["move-focus", "up"],
      ["split-pane", "-V", "--size", String(1 / 2), ...attach("two", "two", true)],
    ]);
    expect(bindNativeSessionName("five|logical").physical).toMatch(/^openrig-native-v1-/);
    // Every pane runs the same attach that `rig attach` runs in the current terminal.
    expect(steps[0]!.slice(-6)).toEqual(tmuxAttachArgv({ session: "one", command: [psmux], serverArgs: server }, "win32"));
  });

  it("opens a tab per page and reports remote seats instead of attaching them", async () => {
    const composed = composeView("saved:pages", ["a", "b", "c"].map(seat => ({ seat, label: seat, tmuxSession: seat, host: null, readOnly: true, alive: true })),
      { resolveHost: () => null, panesPerPage: 2, localTmux: psmux, localTmuxServer: server });
    const remote = { seat: "remote", label: "remote", paneCommand: "ssh -t host tmux", readOnly: true, host: "box" };
    composed.opened.push(remote);
    composed.pages[1]!.push(remote);
    const { deps, client, launch } = setup(composed);

    const result = await openTerminalWindow(client, "saved:pages", "tmux", deps);

    expect(result).toMatchObject({ ok: true, opened: ["a", "b", "c"], remote: [], pages: 2, degraded: [{ seat: "remote", host: "box" }] });
    const steps = commands(launch.mock.calls[0]![1]);
    expect(steps.map(step => step.filter(word => ["new-tab", "split-pane", "focus-tab"].includes(word)))).toEqual([["new-tab"], ["split-pane"], ["new-tab"], ["focus-tab"]]);
    expect(steps.flat()).not.toContain("ssh");
  });

  it.each([
    [{ SystemRoot: "C:\\Windows", CI: "true" }, "This is a CI run."],
    [{ SystemRoot: "C:\\Windows", SSH_CONNECTION: "1 2 3 4" }, "SSH session"],
  ])("opens nothing without a local desktop (%j)", async (env, reason) => {
    const composed = composeView("saved:x", [{ seat: "a", label: "a", tmuxSession: "a", host: null, readOnly: false, alive: true }],
      { resolveHost: () => null, localTmux: psmux, localTmuxServer: server });
    const { deps, client, launch, get } = setup(composed, env);
    const result = await openTerminalWindow(client, "saved:x", undefined, deps);
    expect(result).toMatchObject({ ok: false, windowAttempted: false });
    expect(result.error).toContain(reason);
    expect(launch).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
});
