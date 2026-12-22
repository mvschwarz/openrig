import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "../src/client.js";
import { openAllTerminalWindows, openTerminalWindow, type WindowDeps } from "../src/terminal-window.js";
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
    if (file === psmux && args.includes("has-session")) return "";
    if (file === psmux && args.includes("show-options")) return bindNativeSessionName("five|logical").marker!;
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
      ["move-focus", "first"],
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
    // Round-trip the launcher argv through a real child without starting Windows Terminal.
    const args = launch.mock.calls[0]![1];
    const received: string[] = JSON.parse(execFileSync(process.execPath, [
      "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...args,
    ], { encoding: "utf8", windowsHide: true }));
    expect(received).toEqual(args);
    const steps = commands(received);
    expect(steps.map(step => step[0] === "--window" ? step[2] : step[0])).toEqual([
      "new-tab", "split-pane", "move-focus", "new-tab", "focus-tab",
    ]);
    expect(steps[2]).toEqual(["move-focus", "first"]);
    expect(steps[4]).toEqual(["focus-tab", "--target", "0"]);
    expect(steps.flat()).not.toContain("ssh");
  });

  it.each([true, false])("degrades an absent mapped seat with a healthy seat present: %s", async mixed => {
    const seats = mixed ? ["missing|mapped", "healthy"] : ["missing|mapped"];
    const composed = composeView("saved:degraded", seats.map(seat => ({
      seat, label: seat, tmuxSession: seat, host: null, readOnly: false, alive: true,
    })), { resolveHost: () => null, localTmux: psmux, localTmuxServer: server });
    const { deps, client, launch } = setup(composed);
    const exec = deps.exec;
    deps.exec = async (file, args) => {
      if (file === psmux && args.includes("has-session")) {
        throw Object.assign(new Error("Command failed: psmux has-session\ncan't find session: mapped"), {
          code: 1, stdout: "", stderr: "can't find session: mapped",
        });
      }
      return exec(file, args);
    };

    const result = await openTerminalWindow(client, "saved:degraded", undefined, deps);

    expect(result).toMatchObject({
      ok: mixed, opened: mixed ? ["healthy"] : [],
      degraded: [{ seat: "missing|mapped", reason: "can't find session: missing|mapped" }],
    });
    if (mixed) {
      expect(launch).toHaveBeenCalledOnce();
      expect(commands(launch.mock.calls[0]![1])).toHaveLength(1);
      expect(launch.mock.calls[0]![1].at(-1)).toBe("=healthy:");
    } else {
      expect(result).toMatchObject({ windowAttempted: false });
      expect(launch).not.toHaveBeenCalled();
    }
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

describe("Windows Terminal --all", () => {
  const local = (rig: string, seats: string[]) => composeView(`rig:${rig}`, seats.map(seat => ({ seat, label: seat, tmuxSession: seat, host: null, readOnly: false, alive: true })),
    { resolveHost: () => null, panesPerPage: 16, localTmux: psmux, localTmuxServer: server });

  function setupAll(previews: Record<string, unknown>, env: NodeJS.ProcessEnv = { SystemRoot: "C:\\Windows" }) {
    const { deps, launch } = setup(local("unused", ["x"]), env);
    const get = vi.fn(async (url: string) => {
      if (url === "/api/terminal/status") return { status: 200, data: { tmux: { mode: "inherit" } } };
      if (url === "/api/terminal/views") return { status: 200, data: { rigIdentities: [{ id: "r-b", name: "beta" }, { id: "r-a", name: "alpha" }, { id: "r-e", name: "empty" }] } };
      const view = decodeURIComponent(/view=([^&]+)/.exec(url)![1]!);
      return { status: 200, data: previews[view] };
    });
    const client = { baseUrl: "http://127.0.0.1:7433", isLocalInstance: async () => true, get } as unknown as DaemonClient;
    return { deps, client, launch, get };
  }

  it("requests one Windows Terminal window per non-empty rig in rig-name order", async () => {
    const empty = local("r-e", []);
    empty.absent.push({ seat: "stopped", host: null, reason: "stopped" });
    const { deps, client, launch, get } = setupAll({
      "rig:r-a": { planId: "a", status: {}, composed: local("r-a", ["a1", "a2"]), skipped: [{ seat: "far", reason: "remote host" }] },
      "rig:r-b": { planId: "b", status: {}, composed: local("r-b", ["b1"]) },
      "rig:r-e": { planId: "e", status: {}, composed: empty },
    });

    const result = await openAllTerminalWindows(client, undefined, deps);

    expect(result).toMatchObject({ ok: true, provider: "tmux", window: { app: "Windows Terminal" }, rigs: [
      { rig: "alpha", view: "rig:r-a", outcome: "opened", opened: ["a1", "a2"], skipped: [{ seat: "far" }] },
      { rig: "beta", view: "rig:r-b", outcome: "opened", opened: ["b1"] },
      { rig: "empty", view: "rig:r-e", outcome: "absent", opened: [], absent: [{ seat: "stopped" }] },
    ] });
    expect(get.mock.calls.map(([url]) => url).filter(url => url.startsWith("/api/terminal/preview"))).toEqual([
      "/api/terminal/preview?view=rig%3Ar-a&provider=herdr&bulk=1&viewportColumns=120",
      "/api/terminal/preview?view=rig%3Ar-b&provider=herdr&bulk=1&viewportColumns=120",
      "/api/terminal/preview?view=rig%3Ar-e&provider=herdr&bulk=1&viewportColumns=120",
    ]);
    expect(launch).toHaveBeenCalledTimes(2);
    const first = commands(launch.mock.calls[0]![1]);
    expect(launch.mock.calls[0]![0]).toBe(wt);
    expect(first[0]!.slice(0, 3)).toEqual(["--window", "new", "new-tab"]);
    expect(first[0]!.slice(-6)).toEqual(tmuxAttachArgv({ session: "a1", command: [psmux], serverArgs: server }, "win32"));
    expect(first[1]!.slice(-6)).toEqual(tmuxAttachArgv({ session: "a2", command: [psmux], serverArgs: server }, "win32"));
    expect(commands(launch.mock.calls[1]![1])[0]!.slice(-6)).toEqual(tmuxAttachArgv({ session: "b1", command: [psmux], serverArgs: server }, "win32"));
  });

  it("uses Windows Terminal for --provider tmux --window and keeps a failed launch per rig", async () => {
    const { deps, client, launch } = setupAll({
      "rig:r-a": { planId: "a", status: {}, composed: local("r-a", ["a1"]) },
      "rig:r-b": { planId: "b", status: {}, composed: local("r-b", ["b1"]) },
      "rig:r-e": { planId: "e", status: {}, composed: local("r-e", []) },
    });
    launch.mockRejectedValueOnce(new Error("spawn failed"));

    const result = await openAllTerminalWindows(client, "tmux", deps);

    expect(result).toMatchObject({ ok: true, provider: "tmux", windowAttempted: true, rigs: [
      { rig: "alpha", outcome: "failed", error: expect.stringContaining("spawn failed") },
      { rig: "beta", outcome: "opened", opened: ["b1"] },
      { rig: "empty", outcome: "absent" },
    ] });
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it("retains an earlier window request and continues when a later rig's session probe fails", async () => {
    const { deps, client, launch } = setupAll({
      "rig:r-a": { composed: local("r-a", ["a1"]) },
      "rig:r-b": { composed: local("r-b", ["b|mapped"]) },
      "rig:r-e": { composed: local("r-e", ["e1"]) },
    });
    const exec = deps.exec;
    deps.exec = async (file, args) => {
      if (file === psmux && args.includes("has-session")) throw new Error("psmux transport failed");
      return exec(file, args);
    };

    const result = await openAllTerminalWindows(client, undefined, deps);

    expect(result).toMatchObject({ ok: true, windowAttempted: true, rigs: [
      { rig: "alpha", outcome: "opened", opened: ["a1"] },
      { rig: "beta", outcome: "failed", opened: [], error: "psmux transport failed" },
      { rig: "empty", outcome: "opened", opened: ["e1"] },
    ] });
    expect(launch.mock.calls.map(([, args]) => args.at(-1))).toEqual(["=a1:", "=e1:"]);
  });

  it("opens nothing and reads no rigs without a local desktop", async () => {
    const { deps, client, launch, get } = setupAll({}, { SystemRoot: "C:\\Windows", CI: "true" });
    const result = await openAllTerminalWindows(client, undefined, deps);
    expect(result).toMatchObject({ ok: false, provider: "tmux", rigs: [], windowAttempted: false, code: "terminal_window_failed" });
    expect(result.error).toContain("This is a CI run.");
    expect(launch).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
});
