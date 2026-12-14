import { it, expect, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeView } from "../../daemon/src/domain/terminal/view-composer.js";
import { openTerminalWindow, type WindowDeps } from "../src/terminal-window.js";
import type { DaemonClient } from "../src/client.js";
import { bindNativeSessionName, NATIVE_LOGICAL_SESSION_OPTION } from "@openrig/daemon/windows-launch";
import { tmuxAttachArgv } from "../src/tmux-attachment.js";

it.skipIf(process.platform !== "win32" || !process.env.OPENRIG_TEST_PSMUX)("opens a legacy psmux session through the Windows Terminal view", async () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-legacy-wt-"));
  const psmux = process.env.OPENRIG_TEST_PSMUX!;
  const name = "openrig-native-v1-legacy-seat";
  const binding = bindNativeSessionName(name);
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, PATH: process.env.PATH,
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
    PSMUX_DATA_DIR: join(root, "registry"), PSMUX_CONFIG_FILE: "NUL" };
  const exec = promisify(execFile);
  const run = async (args: string[]) => (await exec(psmux, args, { env, encoding: "utf8", timeout: 10000, windowsHide: true })).stdout;
  try {
    await run(["new-session", "-d", "-s", name, "--", process.execPath, "-e", "setInterval(()=>{},1000)"]);
    const composed = composeView("saved:legacy", [{ seat: name, label: name, tmuxSession: name, host: null, readOnly: false, alive: true }],
      { resolveHost: () => null, panesPerPage: 1, localTmux: psmux });
    const launch = vi.fn(async (_file: string, _args: string[]) => {});
    const deps = { platform: "win32", env, exists: () => false,
      exec: async (file: string, args: string[]) => file === psmux ? run(args) : "C:\\Windows\\wt.exe",
      launch, sleep: async () => {}, id: () => "id", herdrConfig: () => "" } as WindowDeps;
    const client = { baseUrl: "http://127.0.0.1:7433", isLocalInstance: async () => true,
      get: async () => ({ status: 200, data: { planId: "plan", status: {}, tmux: { mode: "inherit" }, composed } }) } as unknown as DaemonClient;
    expect(await openTerminalWindow(client, "saved:legacy", undefined, deps)).toMatchObject({ ok: true, opened: [name] });
    const args = launch.mock.calls[0]![1];
    expect(args.slice(-2)).toEqual(["-t", `=${name}:`]);
    expect(tmuxAttachArgv({ session: name, command: [psmux], serverArgs: [] }, "win32").at(-1)).toBe(`=${binding.physical}:`);
    await run(["has-session", "-t", args.at(-1)!]);
    await run(["new-session", "-d", "-s", binding.physical, "--", process.execPath, "-e", "setInterval(()=>{},1000)"]);
    launch.mockClear();
    const unmarked = await openTerminalWindow(client, "saved:legacy", undefined, deps);
    expect(unmarked).toMatchObject({ ok: true }); // The original unmarked legacy remains authoritative.
    await run(["set-option", "-t", `=${binding.physical}:`, NATIVE_LOGICAL_SESSION_OPTION, binding.marker!]);
    launch.mockClear();
    const ambiguous = await openTerminalWindow(client, "saved:legacy", undefined, deps);
    expect(ambiguous).toMatchObject({
      ok: false, opened: [], windowAttempted: false,
      degraded: [{ seat: name, reason: expect.stringContaining("Ambiguous native logical session name") }],
    });
    expect(launch).not.toHaveBeenCalled();
    await run(["kill-session", "-t", `=${name}`]);
    await run(["set-option", "-t", `=${binding.physical}:`, NATIVE_LOGICAL_SESSION_OPTION, "wrong"]);
    const untrusted = await openTerminalWindow(client, "saved:legacy", undefined, deps);
    expect(untrusted).toMatchObject({
      ok: false, opened: [], windowAttempted: false,
      degraded: [{ seat: name, reason: expect.stringContaining("no matching logical identity marker") }],
    });
    expect(launch).not.toHaveBeenCalled();
  } finally {
    await run(["kill-session", "-t", `=${binding.physical}`]).catch(() => {});
    await run(["kill-session", "-t", `=${name}`]).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});
